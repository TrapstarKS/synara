import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import {
  readHubOptions,
  hubPeerUrl,
  hubPeerMcpUrl,
  hubClientAddress,
  hubPeerRoute,
  createHubRouteLimiter,
  hubBridgeRequest,
  peerHubBridge,
  bridgeRoutes,
  bridgeFallsBack,
} from "./hub.mjs";
import { adminAddress } from "./admin.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import { writeVpsConnection } from "./vps-connection.mjs";

const configured = (target, origin = "https://mac.example.test") => ({
  SYNARA_MOBILE_HUB: "1",
  SYNARA_MOBILE_ORIGIN: "https://hub.example.test",
  SYNARA_MOBILE_HUB_PEERS: JSON.stringify({ [origin]: target }),
});

test("hub configuration permits only exact HTTPS identities mapped to fixed loopback ports", () => {
  const options = readHubOptions(configured("http://127.0.0.1:62001"));
  assert.equal(
    hubPeerUrl(options.targets, "https://mac.example.test", "/ws?resume=1").href,
    "http://127.0.0.1:62001/ws?resume=1",
  );
  assert.throws(() => hubPeerUrl(options.targets, "https://unknown.example.test", "/"));
  assert.throws(() =>
    hubPeerUrl(options.targets, "https://mac.example.test", "https://evil.test/"),
  );
  for (const target of [
    "http://192.168.1.1:62001",
    "https://127.0.0.1:62001",
    "http://localhost:62001",
    "http://127.1:62001",
    "http://127.0.0.1:80",
    "http://127.0.0.1:62001/path",
    "http://user:secret@127.0.0.1:62001",
    "http://127.0.0.1:62001/?q=1",
  ])
    assert.throws(() => readHubOptions(configured(target)), target);
  for (const origin of [
    "http://mac.example.test",
    "https://mac.example.test/path",
    "https://user:secret@mac.example.test",
    "https://mac.example.test#x",
  ])
    assert.throws(() => readHubOptions(configured("http://127.0.0.1:62001", origin)), origin);
  assert.throws(() => readHubOptions({ SYNARA_MOBILE_HUB: "1" }));
  assert.throws(() => readHubOptions({ SYNARA_MOBILE_TRUSTED_PROXY_HOPS: "-1" }));
  assert.throws(() => readHubOptions({ SYNARA_MOBILE_HUB_PEERS: "{}" }));
});

test("hubPeerUrl rejects unlisted path", () => {
  const { targets } = readHubOptions(configured("http://127.0.0.1:62001"));
  const peer = "https://mac.example.test";
  for (const [path, method] of [
    ["/", "GET"],
    ["/thread-1?view=diff", "GET"],
    ["/assets/index-abc123.js", "GET"],
    ["/favicon.ico", "HEAD"],
    ["/ws", "GET"],
    ["/ws/remote/host-1", "GET"],
    ["/api/auth/session", "GET"],
    ["/api/auth/ws-token", "POST"],
    ["/api/attachments/upload", "POST"],
    ["/api/voice/transcribe", "POST"],
    ["/attachments/abc.png", "GET"],
    ["/api/local-image?path=x", "GET"],
    ["/mobile/events", "GET"],
    ["/mobile/api/pair", "POST"],
  ])
    assert.equal(hubPeerUrl(targets, peer, path, method).origin, "http://127.0.0.1:62001", path);
  for (const [path, method] of [
    ["/mcp/external", "POST"],
    ["/mcp", "GET"],
    ["/mcp/chatgpt/x", "POST"],
    ["/oauth/mcp/callback", "GET"],
    ["/provider/chatgpt/browser/pair", "GET"],
    ["/api/auth/pairing-token", "POST"],
    ["/api/auth/clients/revoke", "POST"],
    ["/api/auth/logout", "POST"],
    ["/api/mcp/external/pair", "POST"],
    ["/api/desktop/shutdown", "POST"],
    ["/health", "GET"],
    ["/thread-1", "POST"],
    ["/attachments/abc.png", "DELETE"],
    ["/mobile/api/peer-pair", "POST"],
    ["/ws/../mcp/external", "GET"],
    ["/attachments/..%2Fapi%2Fauth%2Fpairing-token", "GET"],
  ]) {
    assert.equal(hubPeerRoute(path, method), null, path);
    assert.throws(() => hubPeerUrl(targets, peer, path, method), { status: 404 }, path);
  }
  assert.equal(hubPeerMcpUrl(targets, peer).href, "http://127.0.0.1:62001/mcp/external");
  assert.throws(() => hubPeerMcpUrl(targets, "https://unknown.example.test"));
});

test("hub route limiter budgets each client per route and resets each minute", () => {
  let now = 0;
  const limited = createHubRouteLimiter(() => now);
  const session = hubPeerRoute("/api/auth/session");
  const page = hubPeerRoute("/");
  for (let index = 0; index < session.perMinute; index++)
    assert.equal(limited("203.0.113.8", session), false);
  assert.equal(limited("203.0.113.8", session), true);
  assert.equal(limited("203.0.113.8", page), false, "other routes keep their own budget");
  assert.equal(limited("203.0.113.9", session), false, "other clients keep their own budget");
  now = 60_001;
  assert.equal(limited("203.0.113.8", session), false);
  assert.equal(limited("hub", hubPeerRoute("/mobile/events")), false);
});

test("hub rate limits use only the explicitly trusted proxy position", () => {
  const request = {
    socket: { remoteAddress: "127.0.0.1" },
    headers: { "x-forwarded-for": "198.51.100.8, 203.0.113.4", "tailscale-user-login": "spoofed" },
  };
  assert.equal(hubClientAddress(request, 0), "127.0.0.1");
  assert.equal(hubClientAddress(request, 1), "203.0.113.4");
  assert.equal(hubClientAddress(request, 2), "198.51.100.8");
  assert.equal(hubClientAddress(request, 3), "127.0.0.1");
  request.headers["x-forwarded-for"] = "not-an-ip";
  assert.equal(hubClientAddress(request, 1), "127.0.0.1");
});

test("hub bridge route needs an upgrade and the route header", () => {
  const { targets } = readHubOptions(configured("http://127.0.0.1:62001"));
  const routed = { "x-synara-peer-route": "hub" };
  assert.equal(hubPeerRoute("/mobile/peer/ws", "GET"), null);
  assert.equal(hubPeerRoute("/mobile/peer/ws", "GET", { headers: routed }), null);
  assert.equal(hubPeerRoute("/mobile/peer/ws", "GET", { upgrade: true }), null);
  for (const bad of ["", "has space", "x".repeat(129)])
    assert.equal(
      hubPeerRoute("/mobile/peer/ws", "GET", {
        headers: { "x-synara-peer-route": bad },
        upgrade: true,
      }),
      null,
    );
  assert.equal(
    hubPeerRoute("/mobile/peer/ws", "GET", { headers: routed, upgrade: true })?.name,
    "bridge",
  );
  assert.equal(hubPeerRoute("/mobile/peer/ws", "POST", { headers: routed, upgrade: true }), null);
  // The generic peer path (HTTP proxy, phone cookie) never carries it.
  assert.throws(() => hubPeerUrl(targets, "https://mac.example.test", "/mobile/peer/ws"), {
    status: 404,
  });
});

test("hub bridge forwards only the bridge credential to the fixed route", () => {
  const { targets } = readHubOptions(configured("http://127.0.0.1:62001"));
  const request = (url, headers = {}) => ({
    url,
    method: "GET",
    headers: {
      "x-synara-peer-route": "hub",
      "x-synara-peer-target": "https://mac.example.test",
      ...headers,
    },
  });
  const forwarded = hubBridgeRequest(targets, request("/mobile/peer/ws?x=1"), "b".repeat(43));
  assert.equal(forwarded.url.href, "ws://127.0.0.1:62001/mobile/peer/ws");
  assert.deepEqual(forwarded.headers, {
    host: "mac.example.test",
    origin: "https://mac.example.test",
    cookie: `synara-bridge=${"b".repeat(43)}`,
    "x-synara-peer-route": "hub",
    "x-synara-peer-actor": "agent",
  });
  // Only the exact `human` attestation crosses the hub; anything else is `agent` (BOTN-D09).
  for (const [presented, expected] of [
    ["human", "human"],
    ["owner", "agent"],
    ["HUMAN", "agent"],
  ])
    assert.equal(
      hubBridgeRequest(
        targets,
        request("/mobile/peer/ws", { "x-synara-peer-actor": presented }),
        "b".repeat(43),
      ).headers["x-synara-peer-actor"],
      expected,
    );
  for (const path of ["/mcp/external", "/api/auth/pairing-token", "/ws", "/mobile/peer/ws/x"])
    assert.throws(() => hubBridgeRequest(targets, request(path), "b".repeat(43)), {
      status: 404,
    });
  assert.throws(
    () =>
      hubBridgeRequest(
        targets,
        request("/mobile/peer/ws", { "x-synara-peer-target": "https://unknown.example.test" }),
        "b".repeat(43),
      ),
    { status: 404 },
  );
  assert.throws(
    () =>
      hubBridgeRequest(
        targets,
        request("/mobile/peer/ws", { "x-synara-peer-route": undefined }),
        "b".repeat(43),
      ),
    { status: 404 },
  );
  for (const token of [undefined, "", "short", "bad token;x=y".repeat(2)])
    assert.throws(() => hubBridgeRequest(targets, request("/mobile/peer/ws"), token), {
      status: 401,
    });
});

test("bridge uses the hub only for an opted-in computer, after the tailnet", () => {
  const peer = { id: "peer-1", origin: "https://mac.tailnet.test:8443" };
  const optIn = {
    enabled: true,
    hubOrigin: "https://hub.example.test",
    computerOrigin: "https://mac.example.test",
  };
  assert.deepEqual(bridgeRoutes(peer), [{ origin: peer.origin, route: "tailnet" }]);
  for (const hubBridge of [
    { ...optIn, enabled: false },
    { ...optIn, enabled: "true" },
    { ...optIn, hubOrigin: "http://hub.example.test" },
    { ...optIn, hubOrigin: "https://hub.example.test/path" },
    { ...optIn, computerOrigin: "https://user:pw@mac.example.test" },
    { ...optIn, computerOrigin: undefined },
  ]) {
    assert.equal(peerHubBridge({ ...peer, hubBridge }), null);
    assert.equal(bridgeRoutes({ ...peer, hubBridge }).length, 1);
  }
  assert.deepEqual(bridgeRoutes({ ...peer, hubBridge: optIn }), [
    { origin: peer.origin, route: "tailnet" },
    {
      origin: "https://hub.example.test",
      route: "hub",
      computer: "https://mac.example.test",
    },
  ]);
  // Only a failed path falls back; the computer's own refusal does not.
  assert.equal(bridgeFallsBack(), true);
  for (const status of [500, 502, 503, 504]) assert.equal(bridgeFallsBack(status), true);
  for (const status of [400, 401, 403, 404, 429]) assert.equal(bridgeFallsBack(status), false);
});

test(
  "hub relays an opted-in bridge link with only the bridge credential",
  { timeout: 20_000 },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-hub-bridge-test-");
    const computerOrigin = "https://mac.example.test";
    const origin = "https://hub.example.test";
    const upgrades = [];
    const computer = http.createServer((_req, res) => res.writeHead(404).end());
    const computerWs = new WebSocketServer({ noServer: true });
    computer.on("upgrade", (req, socket, head) => {
      upgrades.push({ url: req.url, headers: req.headers });
      if (req.headers.cookie === "synara-bridge=refused-bridge-fixture") {
        socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
        return;
      }
      computerWs.handleUpgrade(req, socket, head, (ws) =>
        ws.on("message", (data, binary) => ws.send(data, { binary })),
      );
    });
    computer.listen(0, "127.0.0.1");
    await once(computer, "listening");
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
          SYNARA_MOBILE_HOME: directory,
          SYNARA_MOBILE_PORT: String(port),
          SYNARA_MOBILE_HUB: "1",
          SYNARA_MOBILE_ORIGIN: origin,
          SYNARA_MOBILE_UPSTREAM: "not-a-local-runtime",
          SYNARA_MOBILE_HUB_PEERS: JSON.stringify({
            [computerOrigin]: `http://127.0.0.1:${computer.address().port}`,
          }),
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
      for (const socket of computerWs.clients) socket.terminate();
      computerWs.close();
      computer.closeAllConnections();
      await new Promise((resolve) => computer.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i >= 400) assert.fail(output);
      try {
        await fetch(`http://127.0.0.1:${port}/mobile/api/status`, {
          headers: { Host: "hub.example.test" },
        });
        break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const bridgeHeaders = {
      Host: "hub.example.test",
      Origin: origin,
      Cookie: "synara-bridge=bridge-fixture-0123456789; synara-mobile=phone; synara-host=x",
      "x-synara-peer-route": "hub",
      "x-synara-peer-target": computerOrigin,
      "x-synara-session-scope": "owner",
    };
    const open = (path, headers) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      ws.on("error", () => {});
      return new Promise((resolve) => {
        ws.once("open", () => resolve(ws));
        ws.once("unexpected-response", (_request, response) => {
          response.resume();
          ws.terminate();
          resolve(response.statusCode);
        });
      });
    };
    const without = (name) =>
      Object.fromEntries(Object.entries(bridgeHeaders).filter(([key]) => key !== name));
    assert.equal(await open("/mobile/peer/ws", without("x-synara-peer-route")), 404);
    assert.equal(
      await open("/mobile/peer/ws", {
        ...bridgeHeaders,
        "x-synara-peer-target": "https://other.example.test",
      }),
      404,
    );
    assert.equal(
      await open("/mobile/peer/ws", { ...bridgeHeaders, Cookie: "synara-mobile=phone" }),
      401,
    );
    assert.equal(
      await open("/mobile/peer/ws", { ...bridgeHeaders, Origin: "https://evil.test" }),
      403,
    );
    assert.equal(upgrades.length, 0, "refusals never reach the computer");
    // The computer's own refusal passes through, so the caller does not retry it.
    assert.equal(
      await open("/mobile/peer/ws", {
        ...bridgeHeaders,
        Cookie: "synara-bridge=refused-bridge-fixture",
      }),
      403,
    );
    const ws = await open("/mobile/peer/ws?resume=1", bridgeHeaders);
    assert.equal(typeof ws, "object", output);
    const forwarded = upgrades.at(-1);
    assert.equal(forwarded.url, "/mobile/peer/ws");
    assert.equal(forwarded.headers.host, "mac.example.test");
    assert.equal(forwarded.headers.origin, computerOrigin);
    assert.equal(forwarded.headers.cookie, "synara-bridge=bridge-fixture-0123456789");
    assert.equal(forwarded.headers["x-synara-peer-route"], "hub");
    assert.equal(forwarded.headers["x-synara-peer-target"], undefined);
    assert.equal(forwarded.headers["x-synara-session-scope"], undefined);
    // The hub rebuilds the actor too: absent stays `agent` (BOTN-D09).
    assert.equal(forwarded.headers["x-synara-peer-actor"], "agent");
    const echo = once(ws, "message");
    ws.send(Buffer.from([7, 8]), { binary: true });
    assert.deepEqual([...(await echo)[0]], [7, 8]);
    ws.close(1000);
    await once(ws, "close");
  },
);

test(
  "hub without a desktop pairs phones and proxies only configured peers with revocation",
  { timeout: 25_000 },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-hub-test-");
    const peerOrigin = "https://mac.example.test";
    const origin = "https://hub.example.test";
    const requests = [];
    const upgrades = [];
    const peer = http.createServer((req, res) => {
      requests.push({ url: req.url, headers: req.headers });
      assert.equal(req.headers.host, "mac.example.test");
      assert.equal(req.headers.origin, peerOrigin);
      if (req.url === "/mobile/api/pair") {
        res.writeHead(200, { "Set-Cookie": "synara-mobile=peer-secret; Path=/; HttpOnly; Secure" });
        return res.end("{}");
      }
      assert.equal(req.headers.cookie, "synara-mobile=peer-secret");
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, path: req.url }));
    });
    const peerWs = new WebSocketServer({ noServer: true });
    peer.on("upgrade", (req, socket, head) => {
      upgrades.push({ url: req.url, headers: req.headers });
      assert.equal(req.headers.host, "mac.example.test");
      assert.equal(req.headers.origin, peerOrigin);
      assert.equal(req.headers.cookie, "synara-mobile=peer-secret");
      peerWs.handleUpgrade(req, socket, head, (ws) => ws.on("message", (data) => ws.send(data)));
    });
    peer.listen(0, "127.0.0.1");
    await once(peer, "listening");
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
          SYNARA_MOBILE_HOME: directory,
          SYNARA_MOBILE_PORT: String(port),
          SYNARA_MOBILE_HUB: "1",
          SYNARA_MOBILE_ORIGIN: origin,
          SYNARA_MOBILE_UPSTREAM: "not-a-local-runtime",
          SYNARA_MOBILE_HUB_PEERS: JSON.stringify({
            [peerOrigin]: `http://127.0.0.1:${peer.address().port}`,
          }),
          SYNARA_MOBILE_TRUSTED_PROXY_HOPS: "1",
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
      for (const socket of peerWs.clients) socket.terminate();
      peerWs.close();
      await new Promise((resolve) => peer.close(resolve));
      await rm(directory, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    for (let attempt = 0; attempt < 200; attempt++) {
      if (child.exitCode !== null) assert.fail(output);
      try {
        await stat(
          process.platform === "win32" ? join(directory, "state.json") : adminAddress(directory),
        );
        if ((await fetch(base + "/mobile/api/status")).ok) break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const adminToken = JSON.parse(await readFile(join(directory, "state.json"), "utf8")).adminToken;
    const admin = (path, data = {}, method = "POST") =>
      new Promise((resolve, reject) => {
        const request = http.request(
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
        request.on("error", reject);
        request.end(method === "GET" ? undefined : JSON.stringify(data));
      });
    const post = (path, data, cookie, headers = {}) =>
      fetch(base + path, {
        method: "POST",
        headers: {
          Origin: origin,
          "Content-Type": "application/json",
          "X-Forwarded-For": "203.0.113.8",
          ...(cookie ? { Cookie: cookie } : {}),
          ...headers,
        },
        body: JSON.stringify(data),
      });
    const pair = await admin("/pair");
    const code = new URLSearchParams(new URL(pair.url).hash.slice(1)).get("pair");
    const paired = await post("/mobile/api/pair", { code, name: "Phone without VPN" });
    assert.equal(paired.status, 200, output);
    assert.match(paired.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
    const cookie = paired.headers.get("set-cookie").split(";")[0];
    // A computer's bridge session gets "may update this machine" only through
    // the admin socket; revoking the computer drops it.
    const bridgePair = await admin("/pair");
    const bridgePaired = await post("/mobile/api/pair", {
      code: new URLSearchParams(new URL(bridgePair.url).hash.slice(1)).get("pair"),
      name: "Hub PC",
      bridge: true,
    });
    const bridgeCookie = bridgePaired.headers
      .getSetCookie()
      .find((entry) => entry.startsWith("synara-bridge="))
      .split(";")[0];
    const bridgeDevice = (await admin("/devices", {}, "GET")).devices.find(
      (entry) => entry.kind === "peer",
    );
    assert.equal(bridgeDevice.name, "Hub PC");
    assert.equal(bridgeDevice.maintenanceGrant, null);
    const grantQuery = `/maintenance-grant?id=${bridgeDevice.id}`;
    assert.equal((await admin(grantQuery, {}, "GET")).granted, false);
    for (const path of ["/maintenance-grant/grant", "/mobile/api/maintenance-grant/grant"])
      assert.notEqual((await post(path, { id: bridgeDevice.id }, bridgeCookie)).status, 200);
    assert.equal((await admin(grantQuery, {}, "GET")).granted, false);
    const unknownGrant = await admin("/maintenance-grant/grant", { id: "missing" });
    assert.equal(unknownGrant.status, 404);
    const granted = await admin("/maintenance-grant/grant", { id: bridgeDevice.id });
    assert.equal(granted.grant.grantedBy, "local");
    assert.equal((await admin(grantQuery, {}, "GET")).granted, true);
    await admin("/maintenance-grant/revoke", { id: bridgeDevice.id });
    assert.equal((await admin(grantQuery, {}, "GET")).granted, false);
    await admin("/maintenance-grant/grant", { id: bridgeDevice.id, grantedBy: "owner-device" });
    assert.equal((await post("/mobile/api/peer/self-revoke", {}, bridgeCookie)).status, 200);
    assert.equal((await admin(grantQuery, {}, "GET")).granted, false);
    const readStatus = (value = cookie) =>
      fetch(base + "/mobile/api/status", { headers: { Cookie: value } }).then((response) =>
        response.json(),
      );
    const empty = await readStatus();
    assert.equal(empty.hub, true);
    assert.equal(empty.hubOrigin, undefined);
    assert.equal(empty.host, null);
    assert.deepEqual(empty.hosts, []);
    assert.equal(
      (await fetch(base + "/", { headers: { Cookie: cookie }, redirect: "manual" })).headers.get(
        "location",
      ),
      "/mobile/computers",
    );
    assert.equal(
      (await fetch(base + "/mobile/host/local", { headers: { Cookie: cookie } })).status,
      404,
    );
    const page = (path, value = cookie) =>
      fetch(base + path, {
        headers: { Cookie: value, Accept: "text/html" },
        redirect: "manual",
      }).then((response) => [response.status, response.headers.get("location")]);
    assert.deepEqual(await page("/mobile/host/local"), [302, "/mobile"]);
    assert.deepEqual(await page("/mobile/missing"), [302, "/mobile"]);
    assert.equal((await post("/mobile/api/preferences", {}, cookie, { Origin: base })).status, 403);
    assert.equal((await post("/mobile/api/peer-pair", {}, cookie)).status, 403);
    const unknown = await admin("/peers", {
      name: "No route",
      link: "https://unknown.example.test/mobile#pair=code",
    });
    assert.equal(unknown.status, 400);
    assert.equal(requests.length, 0, "unknown hosts must never trigger a network request");
    const added = await admin("/peers", { name: "Mac", link: `${peerOrigin}/mobile#pair=code` });
    assert.equal(added.status, 200);
    assert.equal(added.origin, peerOrigin);
    const selected = `${cookie}; synara-host=${added.id}`;
    assert.equal((await readStatus(selected)).hosts.length, 1);
    assert.equal(JSON.stringify(await readStatus(selected)).includes("peer-secret"), false);
    const response = await fetch(base + "/resource?file=1", {
      headers: {
        Cookie: selected,
        Origin: origin,
        "X-Forwarded-For": "203.0.113.8",
        "Tailscale-User-Login": "spoofed",
        Forwarded: "for=evil",
      },
    });
    assert.deepEqual(await response.json(), { ok: true, path: "/resource?file=1" });
    const sent = requests.at(-1).headers;
    const forwarded = requests.length;
    for (const [path, method] of [
      ["/mcp/external", "POST"],
      ["/api/auth/pairing-token", "POST"],
      ["/oauth/mcp/callback", "GET"],
    ]) {
      const refused = await fetch(base + path, {
        method,
        headers: { Cookie: selected, Origin: origin, "Content-Type": "application/json" },
        ...(method === "POST" ? { body: "{}" } : {}),
      });
      assert.equal(refused.status, 404, path);
    }
    assert.equal(requests.length, forwarded, "unlisted paths never reach the computer");
    const refusedSocket = new WebSocket(base.replace("http:", "ws:") + "/wsx", {
      headers: { Host: "hub.example.test", Origin: origin, Cookie: selected },
    });
    const [, refusedUpgrade] = await once(refusedSocket, "unexpected-response");
    assert.equal(refusedUpgrade.statusCode, 404);
    assert.equal(sent["tailscale-user-login"], undefined);
    assert.equal(sent["x-forwarded-for"], undefined);
    assert.equal(sent.forwarded, undefined);
    const socket = new WebSocket(base.replace("http:", "ws:") + "/ws?resume=1", {
      headers: { Host: "hub.example.test", Origin: origin, Cookie: selected },
    });
    await once(socket, "open");
    const echoed = once(socket, "message");
    socket.send("hello");
    assert.equal(String((await echoed)[0]), "hello");
    assert.equal(upgrades.at(-1).url, "/ws?resume=1");
    const relayPath = "/ws/peers/pc-1/ws";
    const relayHeaders = { Host: "hub.example.test", Origin: origin, Cookie: selected };
    const negotiation = await fetch(base + relayPath + "/negotiate", { headers: relayHeaders });
    assert.equal((await negotiation.json()).path, relayPath + "/negotiate");
    const relay = new WebSocket(base.replace("http:", "ws:") + relayPath, {
      headers: relayHeaders,
    });
    await once(relay, "open");
    assert.equal(upgrades.at(-1).url, relayPath);
    const relayClosed = once(relay, "close");
    const closed = once(socket, "close");
    await admin("/peers/remove", { id: added.id });
    await Promise.all([closed, relayClosed]);
    assert.deepEqual((await readStatus()).hosts, []);
    assert.equal((await fetch(base + "/resource", { headers: { Cookie: selected } })).status, 409);
    assert.deepEqual(await page("/thread-1", selected), [302, "/mobile/computers"]);
    for (let index = 0; index < 11; index++) {
      const limited = await post("/mobile/api/pair", { code: "wrong" }, null, {
        "X-Forwarded-For": `198.51.100.${index}, 203.0.113.9`,
        "Tailscale-User-Login": `spoofed-${index}`,
      });
      assert.equal(limited.status, index === 10 ? 429 : 401);
    }
    assert.equal(
      (
        await post("/mobile/api/pair", { code: "wrong" }, null, {
          "X-Forwarded-For": "203.0.113.10",
        })
      ).status,
      401,
    );
    await post("/mobile/api/logout", {}, cookie);
    assert.equal((await readStatus()).paired, false);
    assert.equal(output.includes("peer-secret"), false);
  },
);

test(
  "a configured source exposes only its public hub origin in status",
  { timeout: 15_000 },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-hub-status-");
    const configuration = writeVpsConnection(directory, {
      version: 1,
      publicOrigin: "https://mac.example.test",
      tunnelUrl: "https://hub.example.test/private-tunnel",
      fingerprint: Buffer.alloc(32, 1).toString("base64"),
      auth: `fixture:${"s".repeat(32)}`,
      reversePort: 62001,
    });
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
          SYNARA_MOBILE_HOME: directory,
          SYNARA_MOBILE_PORT: String(port),
          SYNARA_MOBILE_HUB: "0",
          SYNARA_MOBILE_HUB_PEERS: "",
          SYNARA_MOBILE_ORIGIN: "https://stale-tailnet.example.test",
          SYNARA_MOBILE_CHISEL_PATH: join(directory, "missing-chisel"),
          SYNARA_MOBILE_UPSTREAM: "http://127.0.0.1:9",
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
      await rm(directory, { recursive: true, force: true });
    });
    let status;
    for (let attempt = 0; attempt < 200; attempt++) {
      if (child.exitCode !== null) assert.fail(output);
      try {
        status = await fetch(`http://127.0.0.1:${port}/mobile/api/status`).then((response) =>
          response.json(),
        );
        break;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.deepEqual(status, {
      paired: false,
      hub: false,
      computerOrigin: "https://mac.example.test",
      hasRemoteComputers: true,
      hubOrigin: "https://hub.example.test",
    });
    const serialized = JSON.stringify(status);
    for (const privateValue of [
      configuration.auth,
      configuration.fingerprint,
      "private-tunnel",
      "62001",
    ])
      assert.equal(serialized.includes(privateValue), false);
    assert.equal(output.includes(configuration.auth), false);
    assert.match(output, /https:\/\/mac\.example\.test\/mobile/);
  },
);
