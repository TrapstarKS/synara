import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { rm, stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { validatePreferences, validateSubscription } from "./store.mjs";
import { adminAddress } from "./admin.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";

test("preferences and outbound push URLs reject untrusted payloads", () => {
  assert.throws(() => validatePreferences({ completed: true }));
  assert.throws(() =>
    validatePreferences({
      completed: true,
      failed: true,
      approval: true,
      input: true,
      extra: true,
    }),
  );
  const keys = { p256dh: "A".repeat(87), auth: "A".repeat(22) };
  for (const endpoint of [
    "http://web.push.apple.com/x",
    "https://127.0.0.1/x",
    "https://web.push.apple.com.evil.test/x",
    "https://web.push.apple.com:444/x",
    "https://user@web.push.apple.com/x",
  ]) {
    assert.throws(() => validateSubscription({ endpoint, keys }));
  }
  assert.equal(
    validateSubscription({ endpoint: "https://web.push.apple.com/test", keys }).endpoint,
    "https://web.push.apple.com/test",
  );
});

test(
  "pairing is one-use; proxy and mutations require a live device; logout cuts its websocket",
  { timeout: 20_000 },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-mobile-test-");
    let disconnectedRequests = 0;
    let peerUnavailable = true;
    const upstream = http.createServer((req, res) => {
      const requestUrl = new URL(req.url, "http://upstream.test");
      if (requestUrl.pathname === "/disconnect") {
        disconnectedRequests += 1;
        req.socket.destroy();
        return;
      }
      if (requestUrl.pathname === "/mobile/api/pair") {
        res.setHeader("Set-Cookie", "synara-mobile=peer-fixture; Path=/; HttpOnly");
        res.end("{}");
        return;
      }
      if (requestUrl.pathname === "/peer-recovery" && peerUnavailable) {
        res.writeHead(502);
        res.end();
        return;
      }
      if (requestUrl.pathname === "/ws/negotiate") {
        res.writeHead(503);
        res.end();
        return;
      }
      if (requestUrl.pathname === "/headers") {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ headers: req.headers, url: req.url }));
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.end("<html><head></head><body>Synara fixture</body></html>");
    });
    const wsServer = new WebSocketServer({ noServer: true });
    let releaseUpgrade;
    let handshakeSeen;
    let pendingUpgradeClosed;
    const rawUpstreamSockets = new Set();
    const upgradeUrls = [];
    upstream.on("upgrade", (req, socket, head) => {
      rawUpstreamSockets.add(socket);
      socket.once("close", () => rawUpstreamSockets.delete(socket));
      socket.on("error", () => {});
      upgradeUrls.push(req.url);
      const accept = () =>
        wsServer.handleUpgrade(req, socket, head, (ws) => wsServer.emit("connection", ws));
      if (req.url.includes("delay")) {
        socket.resume();
        socket.once("end", () => socket.destroy());
        releaseUpgrade = accept;
        socket.once("close", () => pendingUpgradeClosed?.());
        handshakeSeen?.();
      } else accept();
    });
    wsServer.on("connection", (ws) => ws.on("message", (data) => ws.send(data)));
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const reservation = http.createServer();
    reservation.listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((r) => reservation.close(r));
    const origin = "https://mobile.test:8443";
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../server.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          SYNARA_MOBILE_HOME: directory,
          SYNARA_MOBILE_ORIGIN: origin,
          SYNARA_MOBILE_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
          SYNARA_MOBILE_UPSTREAM_TOKEN: "desktop-secret",
          SYNARA_MOBILE_PORT: String(port),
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
      for (const ws of wsServer.clients) ws.terminate();
      for (const socket of rawUpstreamSockets) socket.destroy();
      wsServer.close();
      await new Promise((r) => upstream.close(r));
      await rm(directory, { recursive: true, force: true });
    });
    const base = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 400; i++) {
      if (child.exitCode !== null) assert.fail(output);
      try {
        await stat(join(directory, process.platform === "win32" ? "state.json" : "admin.sock"));
        ready = (await fetch(base + "/mobile/api/status")).ok;
        if (ready) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(ready, true, output);
    assert.equal((await fetch(base + "/", { redirect: "manual" })).status, 302);
    assert.equal(
      (await fetch(base + "/api/private", { method: "POST", headers: { Origin: origin } })).status,
      401,
    );
    assert.equal((await fetch(base + "/mobile")).status, 200);
    assert.equal(
      (await fetch(base + "/mobile/icon.svg", { headers: { Origin: base } })).status,
      200,
    );
    const adminToken = JSON.parse(await readFile(join(directory, "state.json"), "utf8")).adminToken;
    if (process.platform === "win32") {
      const rejected = await new Promise((resolve, reject) => {
        const request = http.request(
          { socketPath: adminAddress(directory), path: "/pair", method: "POST" },
          (response) => {
            response.resume();
            resolve(response.statusCode);
          },
        );
        request.on("error", reject);
        request.end("{}");
      });
      assert.equal(rejected, 403, "Named pipe access alone must not grant administration");
    }
    function admin(path, method = "POST", data = {}) {
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            socketPath: adminAddress(directory),
            path,
            method,
            headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {},
          },
          (res) => {
            let body = "";
            res.on("data", (chunk) => (body += chunk));
            res.on("end", () => resolve(JSON.parse(body)));
          },
        );
        req.on("error", reject);
        req.end(method === "GET" ? undefined : JSON.stringify(data));
      });
    }
    const { url } = await admin("/pair");
    const code = new URLSearchParams(new URL(url).hash.slice(1)).get("pair");
    const post = (path, data, cookie, requestOrigin = origin) =>
      fetch(base + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: requestOrigin,
          ...(cookie ? { Cookie: cookie } : {}),
        },
        body: JSON.stringify(data),
      });
    assert.equal((await post("/mobile/api/pair", { code }, null, "https://evil.test")).status, 403);
    const paired = await post("/mobile/api/pair", { code, name: "Test phone" });
    assert.equal(paired.status, 200);
    const rawCookie = paired.headers.get("set-cookie");
    assert.match(rawCookie, /HttpOnly; Secure; SameSite=Strict/);
    const cookie = rawCookie.split(";")[0];
    assert.equal((await post("/mobile/api/pair", { code })).status, 401);
    const status = await (
      await fetch(base + "/mobile/api/status", { headers: { Cookie: cookie } })
    ).json();
    assert.equal(status.paired, true);
    assert.equal(status.name, "Test phone");
    const preferences = { completed: false, failed: true, approval: true, input: false };
    assert.equal((await post("/mobile/api/preferences", preferences, cookie)).status, 200);
    // The desktop app acts on loopback with its own page origin; a request
    // relayed by Tailscale Serve cannot borrow that origin.
    assert.equal(status.hosts[0].id, "local");
    assert.equal((await fetch(base + "/mobile/computers")).status, 200);
    assert.equal((await post("/mobile/api/preferences", preferences, cookie, base)).status, 200);
    const relayed = await fetch(base + "/mobile/api/preferences", {
      method: "POST",
      headers: { Origin: base, Cookie: cookie, "Tailscale-User-Login": "me@example.com" },
      body: JSON.stringify(preferences),
    });
    assert.equal(relayed.status, 403);
    const saved = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    assert.deepEqual(saved.devices[0].preferences, preferences);
    if (process.platform !== "win32") {
      assert.equal((await stat(join(directory, "state.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(directory, "admin.sock"))).mode & 0o777, 0o600);
    }
    const proxied = await fetch(base + "/", { headers: { Cookie: cookie } });
    assert.equal(proxied.status, 200);
    const proxiedHtml = await proxied.text();
    assert.match(proxiedHtml, /mobile\/manifest.webmanifest/);
    assert.match(proxiedHtml, /name="synara-mobile-remote" content="true"/);
    const proxiedRequest = await (
      await fetch(base + "/headers?token=untrusted&client=mobile", {
        headers: { Cookie: cookie + "; synara-session=target", Origin: origin },
      })
    ).json();
    assert.equal(proxiedRequest.headers.cookie, "synara-session=target");
    assert.equal(proxiedRequest.headers.origin, `http://127.0.0.1:${upstream.address().port}`);
    const proxiedUrl = new URL(proxiedRequest.url, "http://upstream.test");
    assert.equal(proxiedUrl.searchParams.get("client"), "mobile");
    assert.equal(proxiedUrl.searchParams.get("token"), "desktop-secret");

    const interrupted = await fetch(base + "/disconnect", {
      headers: { Cookie: cookie, Accept: "text/html" },
    });
    assert.equal(interrupted.status, 503);
    assert.equal(interrupted.headers.get("retry-after"), "2");
    assert.match(await interrupted.text(), /http-equiv="refresh"/);
    const beforeMutation = disconnectedRequests;
    const interruptedMutation = await post("/disconnect", { action: "once" }, cookie);
    assert.equal(interruptedMutation.status, 503);
    assert.equal(disconnectedRequests, beforeMutation + 1, "a failed mutation is never replayed");

    const peer = await admin("/peers", "POST", {
      name: "Windows fixture",
      link: `http://127.0.0.1:${upstream.address().port}/mobile#pair=fixture`,
    });
    const peerCookie = `${cookie}; synara-host=${peer.id}`;
    const unavailablePeer = await fetch(base + "/peer-recovery", {
      headers: { Cookie: peerCookie, Accept: "text/html" },
    });
    assert.equal(unavailablePeer.status, 503, "empty Tailscale gateway errors show recovery");
    assert.match(await unavailablePeer.text(), /reconecta automaticamente/);
    const unavailableApi = await fetch(base + "/peer-recovery", {
      headers: { Cookie: peerCookie, Accept: "application/json" },
    });
    assert.equal(unavailableApi.status, 503);
    assert.equal(typeof (await unavailableApi.json()).error, "string");
    peerUnavailable = false;
    const recoveredPeer = await fetch(base + "/peer-recovery", {
      headers: { Cookie: peerCookie, Accept: "text/html" },
    });
    assert.equal(recoveredPeer.status, 200);
    assert.match(await recoveredPeer.text(), /Synara fixture/);
    await admin("/peers/remove", "POST", { id: peer.id });
    assert.equal(
      (await post("/mobile/api/subscribe", { endpoint: "https://localhost/push" }, cookie)).status,
      400,
    );
    assert.equal((await post("/mobile/api/test", {}, cookie)).status, 409);
    const ws = new WebSocket(base.replace("http:", "ws:") + "/ws", {
      headers: { Cookie: cookie, Origin: origin, Host: "mobile.test:8443" },
    });
    await once(ws, "open");
    const echoed = once(ws, "message");
    ws.send("hello");
    assert.equal(String((await echoed)[0]), "hello");
    assert.equal(
      new URL(upgradeUrls.at(-1), "http://local").searchParams.get("token"),
      "desktop-secret",
    );
    const delayedUpgrade = new Promise((resolve) => {
      handshakeSeen = resolve;
    });
    const cancelledUpgrade = new Promise((resolve) => {
      pendingUpgradeClosed = resolve;
    });
    const resetClient = net.connect(port, "127.0.0.1");
    resetClient.on("error", () => {});
    await once(resetClient, "connect");
    resetClient.write(
      [
        "GET /ws?delay=reset HTTP/1.1",
        "Host: mobile.test:8443",
        `Origin: ${origin}`,
        `Cookie: ${cookie}`,
        "Connection: Upgrade",
        "Upgrade: websocket",
        "Sec-WebSocket-Version: 13",
        "Sec-WebSocket-Key: MDEyMzQ1Njc4OWFiY2RlZg==",
        "",
        "",
      ].join("\r\n"),
    );
    await delayedUpgrade;
    const resetClientClosed = once(resetClient, "close");
    resetClient.resetAndDestroy();
    await resetClientClosed;
    const survived = await Promise.race([
      cancelledUpgrade.then(() => true),
      once(child, "exit").then(() => false),
    ]);
    assert.equal(survived, true, output);
    assert.equal(
      (await fetch(base + "/mobile/api/status", { headers: { Cookie: cookie } })).status,
      200,
      "an incoming TCP reset during the upstream handshake must not terminate the companion",
    );
    const survivingReply = once(ws, "message");
    ws.send("another stream remains alive");
    assert.equal(String((await survivingReply)[0]), "another stream remains alive");
    const closed = once(ws, "close");
    assert.equal((await post("/mobile/api/logout", {}, cookie)).status, 200);
    await closed;
    assert.equal(
      (await (await fetch(base + "/mobile/api/status", { headers: { Cookie: cookie } })).json())
        .paired,
      false,
    );
    assert.equal((await admin("/devices", "GET")).devices.length, 0);
    const nextPair = await admin("/pair");
    const nextCode = new URLSearchParams(new URL(nextPair.url).hash.slice(1)).get("pair");
    const nextResponse = await post("/mobile/api/pair", {
      code: nextCode,
      name: "Pending handshake",
    });
    const nextCookie = nextResponse.headers.get("set-cookie").split(";")[0];
    const enteredHandshake = new Promise((r) => {
      handshakeSeen = r;
    });
    const pending = new WebSocket(base.replace("http:", "ws:") + "/ws?delay", {
      headers: { Cookie: nextCookie, Origin: origin, Host: "mobile.test:8443" },
    });
    pending.on("error", () => {});
    const rejected = new Promise((resolve) =>
      pending.on("unexpected-response", (_req, response) => {
        response.resume();
        pending.terminate();
        resolve(response.statusCode);
      }),
    );
    await enteredHandshake;
    const [{ id: nextId }] = (await admin("/devices", "GET")).devices;
    await admin("/revoke", "POST", { id: nextId });
    releaseUpgrade();
    assert.equal(await rejected, 403, "revocation wins over an in-flight upstream handshake");
  },
);

test("threads endpoint aggregates peers", { timeout: 20_000 }, async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-threads-");
  const peerToken = "peer-device-fixture";
  const peerRequests = [];
  const peerServer = http.createServer((req, res) => {
    peerRequests.push({ url: req.url, cookie: req.headers.cookie });
    if (
      !req.url.startsWith("/mobile/api/threads") ||
      req.headers.cookie !== `synara-mobile=${peerToken}`
    ) {
      res.writeHead(401).end();
      return;
    }
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        threads: [
          {
            id: "t-peer",
            title: "Peer task",
            projectId: "p-peer",
            project: "Peer project",
            state: "running",
            approval: true,
            input: false,
            updatedAt: "2026-12-08T12:00:00.000Z",
            transcript: "must not be relayed",
          },
          { id: 42, updatedAt: "2026-12-08T12:00:00.000Z" },
        ],
      }),
    );
  });
  const peerSockets = new WebSocketServer({ noServer: true });
  peerServer.on("upgrade", (req, socket, head) => {
    if (req.url !== "/mobile/events" || req.headers.cookie !== `synara-mobile=${peerToken}`)
      return socket.destroy();
    peerSockets.handleUpgrade(req, socket, head, () => {});
  });
  peerServer.listen(0, "127.0.0.1");
  await once(peerServer, "listening");
  const peerOrigin = `http://127.0.0.1:${peerServer.address().port}`;
  const reservation = http.createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((r) => reservation.close(r));
  const token = "phone-device-fixture";
  const { writeFileSync } = await import("node:fs");
  const { hash } = await import("./store.mjs");
  writeFileSync(
    join(directory, "state.json"),
    JSON.stringify({
      version: 1,
      devices: [
        {
          id: "phone",
          tokenHash: hash(token),
          name: "Phone",
          expiresAt: Date.now() + 86400_000,
          preferences: { completed: true, failed: true, approval: true, input: true },
        },
      ],
      outbox: [],
      peers: [{ id: "peer-1", name: "Windows fixture", origin: peerOrigin, token: peerToken }],
      checkpoint: {
        version: 1,
        scope: peerOrigin,
        initialized: true,
        startedAt: "2026-12-08T00:00:00.000Z",
        seen: [],
        threads: [
          ...["t-local", "t-archived"].map((id) => ({
            id,
            title: "Local task",
            projectId: "p-local",
            turn: "turn-1",
            state: "completed",
            approval: false,
            input: false,
            archived: id === "t-archived",
            updatedAt: "2026-12-08T13:00:00.000Z",
          })),
        ],
      },
    }),
    { mode: 0o600 },
  );
  const origin = "https://mobile.test:8443";
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL("../server.mjs", import.meta.url))],
    {
      env: {
        ...process.env,
        SYNARA_MOBILE_HOME: directory,
        SYNARA_MOBILE_ORIGIN: origin,
        SYNARA_MOBILE_NAME: "Mac fixture",
        // The peer fixture refuses the shell socket, so local threads come from the checkpoint.
        SYNARA_MOBILE_UPSTREAM: peerOrigin,
        SYNARA_MOBILE_PORT: String(port),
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
    for (const ws of peerSockets.clients) ws.terminate();
    peerSockets.close();
    peerServer.closeAllConnections();
    await new Promise((r) => peerServer.close(r));
    await rm(directory, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${port}/mobile/api/threads`;
  let response;
  for (let i = 0; i < 400; i++) {
    if (child.exitCode !== null) assert.fail(output);
    try {
      response = await fetch(url, { headers: { Cookie: `synara-mobile=${token}` } });
      const { threads } = await response.clone().json();
      if (threads.some((thread) => thread.computerId === "peer-1")) break;
    } catch {}
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal((await fetch(url)).status, 401, "requires an authenticated device");
  assert.deepEqual((await response.json()).threads, [
    {
      id: "t-local",
      title: "Local task",
      projectId: "p-local",
      project: null,
      state: "completed",
      approval: false,
      input: false,
      updatedAt: "2026-12-08T13:00:00.000Z",
      computerId: "local",
      computer: "Mac fixture",
      url: "/mobile/host/local?to=%2Ft-local",
    },
    {
      id: "t-peer",
      title: "Peer task",
      projectId: "p-peer",
      project: "Peer project",
      state: "running",
      approval: true,
      input: false,
      updatedAt: "2026-12-08T12:00:00.000Z",
      computerId: "peer-1",
      computer: "Windows fixture",
      url: "/mobile/host/peer-1?to=%2Ft-peer",
    },
  ]);
  const peerCall = peerRequests.find((request) => request.url.startsWith("/mobile/api/threads"));
  assert.equal(peerCall.url, "/mobile/api/threads?scope=local", "peers answer for themselves only");
  assert.equal(peerCall.cookie, `synara-mobile=${peerToken}`, "uses the hub's device session");
  const scoped = await fetch(`${url}?scope=local`, {
    headers: { Cookie: `synara-mobile=${token}` },
  });
  assert.deepEqual(
    (await scoped.json()).threads.map((thread) => thread.id),
    ["t-local"],
  );
});
