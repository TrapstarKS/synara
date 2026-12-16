import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { rm, stat, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
    const upgradeHeaders = [];
    upstream.on("upgrade", (req, socket, head) => {
      upgradeHeaders.push(req.headers);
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
    wsServer.on("connection", (ws) =>
      ws.on("message", (data) => {
        // `close:<code>` asks this Synara fixture to end the session with that code.
        const closeCode = /^close:(\d{4})$/.exec(String(data))?.[1];
        if (closeCode) ws.close(Number(closeCode), "Fixture closed");
        else ws.send(data);
      }),
    );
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
    // pair ignores kind from body: the role comes from the issued code.
    const paired = await post("/mobile/api/pair", { code, name: "Test phone", kind: "owner" });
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
    assert.equal(saved.devices[0].kind, "phone");
    // peer pairing issues a bridge credential: a second, `kind: peer` session.
    const bridgeLink = await admin("/pair");
    const bridgeCode = new URLSearchParams(new URL(bridgeLink.url).hash.slice(1)).get("pair");
    const computer = await post("/mobile/api/pair", { code: bridgeCode, bridge: true });
    assert.equal(computer.status, 200);
    const issued = computer.headers.getSetCookie();
    assert.match(issued[0], /^synara-mobile=/);
    assert.match(issued[1], /^synara-bridge=[^;]+; Path=\/mobile\/peer; HttpOnly; Secure/);
    const withBridge = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
    assert.deepEqual(
      withBridge.devices.slice(-2).map((device) => device.kind),
      ["phone", "peer"],
    );
    const bridgeCookieValue = issued[1].split(";")[0];
    const bridgeStatus = await (
      await fetch(base + "/mobile/api/status", { headers: { Cookie: bridgeCookieValue } })
    ).json();
    assert.notEqual(bridgeStatus.paired, true);
    const bridgeSocket = (headers, path = "/mobile/peer/ws?token=forged") => {
      const ws = new WebSocket(base.replace("http:", "ws:") + path, {
        headers: { Origin: origin, Host: "mobile.test:8443", ...headers },
      });
      ws.on("error", () => {});
      return new Promise((resolve) => {
        ws.once("open", () => resolve(ws));
        ws.once("unexpected-response", (_req, response) => {
          response.resume();
          ws.terminate();
          resolve(response.statusCode);
        });
      });
    };
    const route = { "x-synara-peer-route": "hub" };
    // peer route rejects phone cookie
    assert.equal(await bridgeSocket(route), 401);
    assert.equal(await bridgeSocket({ ...route, Cookie: cookie }), 403);
    assert.equal(await bridgeSocket({ ...route, Cookie: `${cookie}; ${bridgeCookieValue}` }), 403);
    assert.equal(await bridgeSocket({ Cookie: bridgeCookieValue }), 400);
    // peer route injects scope
    const bridged = await bridgeSocket({
      ...route,
      Cookie: bridgeCookieValue,
      "x-synara-session-scope": "owner",
      "x-forwarded-for": "203.0.113.9",
    });
    assert.equal(typeof bridged, "object");
    const forwarded = upgradeHeaders.at(-1);
    assert.equal(forwarded["x-synara-session-scope"], "peer");
    assert.equal(forwarded["x-synara-peer-route"], "hub");
    // No attestation is an agent, never a human (BOTN-D09).
    assert.equal(forwarded["x-synara-peer-actor"], "agent");
    assert.equal(forwarded.origin, `http://127.0.0.1:${upstream.address().port}`);
    assert.equal(forwarded.cookie, undefined);
    assert.equal(forwarded["x-forwarded-for"], undefined);
    const bridgedUrl = new URL(upgradeUrls.at(-1), "http://local");
    assert.equal(bridgedUrl.pathname, "/ws");
    assert.equal(bridgedUrl.searchParams.getAll("token").join(), "desktop-secret");
    const bridgedEcho = once(bridged, "message");
    bridged.send("bridge");
    assert.equal(String((await bridgedEcho)[0]), "bridge");
    bridged.terminate();
    // Synara's own close code reaches the calling computer instead of a generic 1012.
    const closing = await bridgeSocket({ ...route, Cookie: bridgeCookieValue });
    assert.equal(typeof closing, "object");
    const bridgeClosed = once(closing, "close");
    closing.send("close:4401");
    assert.equal((await bridgeClosed)[0], 4401);
    // The actor is rebuilt from scratch: only the exact `human` crosses, a forged value is `agent`.
    for (const [presented, expected] of [
      ["human", "human"],
      ["agent", "agent"],
      ["owner", "agent"],
      ["Human", "agent"],
    ]) {
      const attested = await bridgeSocket({
        ...route,
        Cookie: bridgeCookieValue,
        "x-synara-peer-actor": presented,
      });
      assert.equal(typeof attested, "object");
      assert.equal(upgradeHeaders.at(-1)["x-synara-peer-actor"], expected, presented);
      attested.terminate();
    }
    // bridge credential cannot open /ws: replayed as the phone cookie, it is
    // refused on /ws*, alerts and proxied HTTP instead of acting as an owner.
    const bridgeAsPhone = `synara-mobile=${bridgeCookieValue.slice("synara-bridge=".length)}`;
    const upgradeStatus = (path) => {
      const ws = new WebSocket(base.replace("http:", "ws:") + path, {
        headers: { Cookie: bridgeAsPhone, Origin: origin, Host: "mobile.test:8443" },
      });
      ws.on("error", () => {});
      return new Promise((resolve) => {
        ws.once("open", () => {
          ws.terminate();
          resolve("open");
        });
        ws.once("unexpected-response", (_req, response) => {
          response.resume();
          ws.terminate();
          resolve(response.statusCode);
        });
      });
    };
    const upgradesBefore = upgradeUrls.length;
    assert.equal(await upgradeStatus("/ws"), 403);
    assert.equal(await upgradeStatus("/ws/negotiate"), 403);
    assert.equal(await upgradeStatus("/mobile/events"), 403);
    assert.equal(upgradeUrls.length, upgradesBefore);
    for (const path of ["/", "/headers", "/mobile/api/threads", "/mobile/api/status"])
      assert.equal(
        (await fetch(base + path, { headers: { Cookie: bridgeAsPhone, Origin: origin } })).status,
        403,
        path,
      );
    assert.equal((await post("/mobile/api/preferences", preferences, bridgeAsPhone)).status, 403);
    // Only the negotiated compatibility query crosses to Synara's `/ws` (DEV-51).
    const negotiated = await bridgeSocket(
      { ...route, Cookie: bridgeCookieValue },
      "/mobile/peer/ws?token=forged&x-synara-protocol-revision=3&x-synara-server-instance=fixture&other=1",
    );
    assert.equal(typeof negotiated, "object");
    const negotiatedUrl = new URL(upgradeUrls.at(-1), "http://local");
    assert.equal(negotiatedUrl.pathname, "/ws");
    assert.deepEqual(Object.fromEntries(negotiatedUrl.searchParams), {
      "x-synara-protocol-revision": "3",
      "x-synara-server-instance": "fixture",
      token: "desktop-secret",
    });
    negotiated.terminate();
    // The negotiation socket is reached the same way, with nothing from the client.
    const bootstrap = await bridgeSocket(
      { ...route, Cookie: bridgeCookieValue },
      "/mobile/peer/ws/bootstrap?x-synara-protocol-revision=3",
    );
    assert.equal(typeof bootstrap, "object");
    const bootstrapUrl = new URL(upgradeUrls.at(-1), "http://local");
    assert.equal(bootstrapUrl.pathname, "/ws/bootstrap");
    assert.deepEqual(Object.fromEntries(bootstrapUrl.searchParams), { token: "desktop-secret" });
    assert.equal(upgradeHeaders.at(-1)["x-synara-session-scope"], "peer");
    bootstrap.terminate();
    assert.equal(
      await bridgeSocket({ ...route, Cookie: bridgeCookieValue }, "/mobile/peer/ws/x"),
      403,
    );
    if (process.platform !== "win32") {
      assert.equal((await stat(join(directory, "state.json"))).mode & 0o777, 0o600);
      assert.equal((await stat(join(directory, "admin.sock"))).mode & 0o777, 0o600);
    }
    const proxied = await fetch(base + "/", { headers: { Cookie: cookie } });
    assert.equal(proxied.status, 200);
    const proxiedHtml = await proxied.text();
    assert.match(proxiedHtml, /mobile\/manifest.webmanifest/);
    assert.match(proxiedHtml, /name="synara-mobile-remote" content="true"/);
    await t.test("Mates installs in its own scope and opens only a paired desktop", async () => {
      const manifest = await (await fetch(base + "/mates/manifest.webmanifest")).json();
      assert.equal(manifest.id, "/mates");
      assert.equal(manifest.scope, "/mates");
      assert.equal(manifest.start_url, "/mates/launch");
      for (const icon of manifest.icons) {
        const response = await fetch(base + icon.src);
        assert.equal(response.headers.get("content-type"), "image/png");
        const png = Buffer.from(await response.arrayBuffer());
        assert.equal(icon.sizes, png.readUInt32BE(16) + "x" + png.readUInt32BE(20));
      }
      const worker = await fetch(base + "/mates/sw.js");
      assert.equal(worker.headers.get("service-worker-allowed"), "/mates");
      assert.equal(
        (await fetch(base + "/mobile/sw.js")).headers.get("service-worker-allowed"),
        "/",
      );
      for (const path of [manifest.start_url, "/mates/install", "/mates"]) {
        const page = await fetch(base + path, { headers: { Cookie: cookie } });
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.match(html, /href="\/mates\/manifest.webmanifest"/);
        assert.match(html, /href="\/mates\/icon-192.png"/);
        assert.doesNotMatch(html, /\/mobile\/manifest.webmanifest/);
      }
      const hop = async (to, headers = { Cookie: cookie }) =>
        fetch(base + "/mates/host/local?to=" + encodeURIComponent(to), {
          headers,
          redirect: "manual",
        });
      assert.equal((await hop("/mates", {})).headers.get("location"), "/mates/install");
      assert.equal((await hop("/mates?mate=one")).headers.get("location"), "/mates?mate=one");
      assert.equal((await hop("//example.org")).headers.get("location"), "/mates");
      assert.equal((await hop("/other")).headers.get("location"), "/mates");
      assert.equal(
        (await hop("/mates", { Cookie: cookie, "sec-fetch-site": "cross-site" })).status,
        403,
      );
    });
    await t.test("HTML responses carry CSP", async () => {
      const pages = [proxied, await fetch(base + "/mobile", { headers: { Cookie: cookie } })];
      for (const page of pages) {
        assert.match(page.headers.get("content-security-policy"), /frame-ancestors 'self'/);
        assert.equal(page.headers.get("x-content-type-options"), "nosniff");
      }
      // The installed PWA's injected shell scripts stay same-origin, which the policy allows.
      assert.match(proxiedHtml, /<script defer src="\/mobile\/install.js">/);
    });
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
    await t.test("host switch rejects cross-site", async () => {
      const hostSwitch = (site) =>
        fetch(`${base}/mobile/host/${peer.id}?to=/`, {
          redirect: "manual",
          headers: { Cookie: cookie, ...(site ? { "Sec-Fetch-Site": site } : {}) },
        });
      for (const site of ["cross-site", "same-site"]) {
        const rejected = await hostSwitch(site);
        assert.equal(rejected.status, 403, site);
        assert.equal(rejected.headers.get("set-cookie"), null, site);
      }
      for (const site of ["same-origin", "none", undefined]) {
        const switched = await hostSwitch(site);
        assert.equal(switched.status, 302, String(site));
        assert.match(switched.headers.get("set-cookie"), /^synara-host=/);
      }
    });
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
    await t.test("rename peer validates length", async () => {
      assert.match(
        (await admin("/peers/rename", "POST", { id: peer.id, name: "  " })).error,
        /1-40/,
      );
      assert.match(
        (await admin("/peers/rename", "POST", { id: peer.id, name: "x".repeat(41) })).error,
        /1-40/,
      );
      assert.equal(
        (await admin("/peers/rename", "POST", { id: "nope", name: "A" })).error,
        "Unknown id",
      );
      assert.deepEqual(await admin("/peers/rename", "POST", { id: peer.id, name: " Studio " }), {
        id: peer.id,
        name: "Studio",
      });
      const listed = (await admin("/peers", "GET")).peers.find((item) => item.id === peer.id);
      assert.equal(listed.name, "Studio");
      assert.equal(listed.hubBridge, false);
      assert.equal((await admin("/peers", "GET")).hubBridgeAvailable, false);
      assert.match(
        (await admin("/peers/hub-bridge", "POST", { id: peer.id, enabled: true })).error,
        /no configured hub/,
        "the hub bridge needs this computer's hub",
      );
      const saved = JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
      assert.equal(saved.peers.find((item) => item.id === peer.id).name, "Studio");
      const [device] = (await admin("/devices", "GET")).devices;
      assert.match(
        (await admin("/devices/rename", "POST", { id: device.id, name: "x".repeat(81) })).error,
        /1-80/,
      );
      await admin("/devices/rename", "POST", { id: device.id, name: "iPad" });
      assert.equal((await admin("/devices", "GET")).devices[0].name, "iPad");
    });
    await t.test("agents permission is off by default and revocable", async () => {
      const listedPeer = async () =>
        (await admin("/peers", "GET")).peers.find((item) => item.id === peer.id);
      const savedPeer = async () =>
        JSON.parse(await readFile(join(directory, "state.json"), "utf8")).peers.find(
          (item) => item.id === peer.id,
        );
      assert.equal((await listedPeer()).agentsAllowed, false);
      assert.match(
        (await admin("/peers/agents", "POST", { id: peer.id, allowed: "yes" })).error,
        /boolean/,
      );
      assert.equal(
        (await admin("/peers/agents", "POST", { id: "nope", allowed: true })).error,
        "Unknown computer",
      );
      await admin("/peers/agents", "POST", { id: peer.id, allowed: true });
      assert.equal((await listedPeer()).agentsAllowed, true);
      assert.equal((await savedPeer()).agentsAllowed, true);
      await admin("/peers/agents", "POST", { id: peer.id, allowed: false });
      assert.equal((await listedPeer()).agentsAllowed, false);
      assert.equal("agentsAllowed" in (await savedPeer()), false);
    });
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
    const peerPath = "/ws/peers/pc-1/ws";
    assert.equal(await bridgeSocket({}, peerPath), 403);
    assert.equal(await bridgeSocket({ Cookie: bridgeAsPhone }, peerPath), 403);
    const relay = await bridgeSocket(
      { Cookie: cookie },
      peerPath + "?x-synara-protocol-revision=3",
    );
    const forwardedRelay = new URL(upgradeUrls.at(-1), "http://local");
    assert.equal(forwardedRelay.pathname, peerPath);
    assert.equal(forwardedRelay.searchParams.get("x-synara-protocol-revision"), "3");
    assert.equal(forwardedRelay.searchParams.get("token"), "desktop-secret");
    const relayClosed = once(relay, "close");
    const closed = once(ws, "close");
    assert.equal((await post("/mobile/api/logout", {}, cookie)).status, 200);
    await Promise.all([closed, relayClosed]);
    assert.equal(
      (await (await fetch(base + "/mobile/api/status", { headers: { Cookie: cookie } })).json())
        .paired,
      false,
    );
    // Only the computer's phone and bridge sessions remain.
    assert.equal((await admin("/devices", "GET")).devices.length, 2);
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
    const { id: nextId } = (await admin("/devices", "GET")).devices.find(
      (device) => device.name === "Pending handshake",
    );
    await admin("/revoke", "POST", { id: nextId });
    releaseUpgrade();
    assert.equal(await rejected, 403, "revocation wins over an in-flight upstream handshake");
  },
);

// A companion whose tailnet holds one hub computer that confirms every nonce.
async function startTailnetCompanion(t, seed) {
  const directory = createPrivateFixtureDirectory("synara-mobile-tailnet-pair-");
  if (seed)
    await writeFile(
      join(directory, "state.json"),
      JSON.stringify({ version: 1, devices: [], outbox: [], checkpoint: null, ...seed }),
    );
  const hubName = "hub.example.ts.net";
  let verifications = 0;
  const verifier = http.createServer((req, res) => {
    verifications += 1;
    res.writeHead(req.url === "/mobile/api/peer-verify" ? 200 : 404).end("{}");
  });
  verifier.listen(0, "127.0.0.1");
  await once(verifier, "listening");
  // Fake `tailscale status` and route the hub's HTTPS name to the local verifier.
  const hook = join(directory, "tailnet-hook.mjs");
  await writeFile(
    hook,
    `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const original = childProcess.execFile;
childProcess.execFile = function (command, args, options, callback) {
  if (!String(command).toLowerCase().includes("tailscale")) return original(command, args, options, callback);
  callback(null, JSON.stringify({
    BackendState: "Running",
    Self: { DNSName: "pc.example.ts.net.", Online: true, UserID: 1 },
    User: { 1: { LoginName: "owner@example.test" } },
    Peer: { a: { DNSName: "${hubName}.", HostName: "hub", Online: true, UserID: 1, OS: "macOS" } },
  }));
  return { kill() {} };
};
syncBuiltinESMExports();
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input);
  if (url.hostname === "${hubName}") url.href = "http://127.0.0.1:${verifier.address().port}" + url.pathname;
  return realFetch(url, { ...init, redirect: "manual" });
};
`,
  );
  const reservation = http.createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const port = reservation.address().port;
  await new Promise((r) => reservation.close(r));
  const origin = "https://mobile.test:8443";
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(hook).href,
      fileURLToPath(new URL("../server.mjs", import.meta.url)),
    ],
    {
      env: {
        ...process.env,
        SYNARA_MOBILE_HOME: directory,
        SYNARA_MOBILE_ORIGIN: origin,
        SYNARA_MOBILE_UPSTREAM: "http://127.0.0.1:9",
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
    await new Promise((r) => verifier.close(r));
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 400 && !ready; i++) {
    if (child.exitCode !== null) assert.fail(output);
    try {
      ready = (await fetch(base + "/mobile/api/status")).ok;
    } catch {}
    if (!ready) await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(ready, true, output);
  const pair = (login, body) =>
    fetch(base + "/mobile/api/peer-pair", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
        "Tailscale-User-Login": login,
      },
      body: JSON.stringify({ origin: `https://${hubName}:8443`, nonce: "n", name: "Hub", ...body }),
    });
  const readState = async () => JSON.parse(await readFile(join(directory, "state.json"), "utf8"));
  function admin(path, method = "POST", data = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ socketPath: adminAddress(directory), path, method }, (res) => {
        let raw = "";
        res.on("data", (chunk) => (raw += chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(raw) }));
      });
      req.on("error", reject);
      req.end(method === "GET" ? undefined : JSON.stringify(data));
    });
  }
  return {
    base,
    origin,
    hubName,
    output: () => output,
    child,
    pair,
    readState,
    admin,
    verifications: () => verifications,
  };
}

test("tailnet peer-pair records a pending request", { timeout: 20_000 }, async (t) => {
  const { hubName, output, pair, readState, verifications } = await startTailnetCompanion(t);

  assert.equal((await pair("someone@example.test")).status, 403);
  assert.equal(verifications(), 0);
  const pending = await pair("owner@example.test", { kind: "owner" });
  assert.equal(pending.status, 202, output());
  assert.deepEqual(await pending.json(), { pending: true });
  assert.equal(pending.headers.getSetCookie().length, 0, "a pending request carries no token");
  // Asking again refreshes the one request instead of piling them up.
  assert.equal((await pair("owner@example.test")).status, 202);
  const state = await readState();
  assert.equal(state.devices.length, 0, "no device without the owner's action");
  assert.equal(state.pendingPeers.length, 1);
  const [request] = state.pendingPeers;
  assert.equal(request.hubOrigin, `https://${hubName}:8443`);
  assert.ok(request.expiresAt > Date.now() && request.expiresAt <= Date.now() + 10 * 60_000);
  assert.equal(JSON.stringify(request).includes("token"), false);
});

test(
  "admin accepts pending peer",
  { timeout: 20_000, skip: process.platform === "win32" && "admin pipe needs the token" },
  async (t) => {
    const { hubName, pair, readState, admin, verifications } = await startTailnetCompanion(t);
    const hubOrigin = `https://${hubName}:8443`;
    assert.equal((await pair("owner@example.test")).status, 202);
    const listed = await admin("/peer-requests", "GET");
    assert.equal(listed.status, 200);
    assert.equal(listed.body.requests.length, 1);
    const [request] = listed.body.requests;
    assert.equal(request.origin, hubOrigin);
    assert.equal(request.accepted, false);

    assert.equal((await admin("/peer-requests/accept", "POST", { id: "nope" })).status, 404);
    assert.equal((await admin("/peer-requests/accept", "POST", { id: request.id })).status, 200);
    assert.equal((await readState()).devices.length, 0, "credentials wait for the verified retry");
    const accepted = await pair("owner@example.test");
    assert.equal(accepted.status, 200);
    const cookies = accepted.headers.getSetCookie().map((entry) => entry.split("=")[0]);
    assert.deepEqual(cookies.toSorted(), ["synara-bridge", "synara-mobile"]);
    let state = await readState();
    assert.deepEqual(state.devices.map((device) => device.kind).toSorted(), ["peer", "phone"]);
    assert.ok(state.devices.every((device) => device.hubOrigin === hubOrigin));
    assert.equal(state.pendingPeers.length, 0, "an acceptance is redeemed once");
    assert.equal(JSON.stringify(state.pendingPeers).includes("token"), false);

    // Declining tombstones the computer: its next attempt is refused, not re-queued.
    assert.equal((await pair("owner@example.test")).status, 202);
    const [next] = (await admin("/peer-requests", "GET")).body.requests;
    assert.notEqual(next.id, request.id);
    assert.equal((await admin("/peer-requests/decline", "POST", { id: next.id })).status, 200);
    assert.equal((await admin("/peer-requests/accept", "POST", { id: next.id })).status, 404);
    state = await readState();
    assert.equal(state.pendingPeers.length, 0);
    assert.equal(state.devices.length, 2, "declining leaves existing sessions alone");
    assert.deepEqual(
      state.tombstones.map(({ origin, reason }) => ({ origin, reason })),
      [{ origin: hubOrigin, reason: "declined" }],
    );
    const before = verifications();
    assert.equal((await pair("owner@example.test")).status, 403);
    assert.equal(verifications(), before, "a tombstoned computer is refused before any callback");
    assert.equal((await readState()).pendingPeers.length, 0);
  },
);

test(
  "self-revoke closes peer sessions",
  { timeout: 30_000, skip: process.platform === "win32" && "admin pipe needs the token" },
  async (t) => {
    const remote = await startTailnetCompanion(t);
    const local = await startTailnetCompanion(t);
    const code = async () =>
      new URLSearchParams(new URL((await remote.admin("/pair")).body.url).hash.slice(1)).get(
        "pair",
      );
    const post = (path, cookie, data = {}) =>
      fetch(remote.base + path, {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: remote.origin, Cookie: cookie },
        body: JSON.stringify(data),
      });
    // An unrelated phone keeps its session through the computer's removal.
    const phone = await post("/mobile/api/pair", "", { code: await code() });
    const phoneCookie = phone.headers.getSetCookie()[0].split(";")[0];
    const added = await local.admin("/peers", "POST", {
      name: "Remote",
      link: `${remote.base}/mobile#pair=${await code()}`,
    });
    assert.equal(added.status, 200, local.output());
    const [peer] = (await local.readState()).peers;
    assert.ok(peer.token && peer.bridgeToken);
    const sessions = (await remote.readState()).devices.slice(1);
    assert.deepEqual(
      sessions.map((device) => device.kind),
      ["phone", "peer"],
    );
    assert.equal(sessions[1].phoneId, sessions[0].id);
    // Only the bridge credential may ask.
    assert.equal(
      (await post("/mobile/api/peer/self-revoke", `synara-bridge=${peer.token}`)).status,
      401,
    );
    const ws = new WebSocket(remote.base.replace("http:", "ws:") + "/mobile/events", {
      headers: { Cookie: `synara-mobile=${peer.token}`, Origin: remote.origin },
    });
    await once(ws, "open");
    const closed = once(ws, "close");

    const removed = await local.admin("/peers/remove", "POST", { id: peer.id });
    assert.deepEqual(removed.body, { ok: true, revoked: true });
    assert.equal((await closed)[0], 1008);
    const localState = await local.readState();
    assert.equal(localState.peers.length, 0);
    assert.deepEqual(
      localState.tombstones.map(({ origin, reason, bridgeToken }) => ({
        origin,
        reason,
        bridgeToken,
      })),
      [{ origin: remote.base, reason: "removed", bridgeToken: undefined }],
      "a revoked removal owes nothing",
    );
    const left = (await remote.readState()).devices;
    assert.deepEqual(
      left.map((device) => device.kind),
      ["phone"],
    );
    assert.equal(
      (await post("/mobile/api/unsubscribe", `synara-mobile=${peer.token}`)).status,
      401,
    );
    assert.equal(
      (await post("/mobile/api/peer/self-revoke", `synara-bridge=${peer.bridgeToken}`)).status,
      401,
    );
    assert.equal((await post("/mobile/api/unsubscribe", phoneCookie)).status, 200);
  },
);

test(
  "removing an offline computer keeps its revoke owed in the tombstone",
  { timeout: 30_000, skip: process.platform === "win32" && "admin pipe needs the token" },
  async (t) => {
    const remote = await startTailnetCompanion(t);
    const local = await startTailnetCompanion(t);
    const code = new URLSearchParams(
      new URL((await remote.admin("/pair")).body.url).hash.slice(1),
    ).get("pair");
    const added = await local.admin("/peers", "POST", {
      name: "Remote",
      link: `${remote.base}/mobile#pair=${code}`,
    });
    assert.equal(added.status, 200, local.output());
    const [peer] = (await local.readState()).peers;
    // Pairing responds before the events socket opens. Avoid racing that upgrade with shutdown.
    await t.waitFor(async () => {
      const { body } = await local.admin("/peers", "GET");
      assert.equal(body.peers[0]?.online, true);
    });
    remote.child.kill("SIGTERM");
    await once(remote.child, "exit");

    const removed = await local.admin("/peers/remove", "POST", { id: peer.id });
    assert.deepEqual(removed.body, { ok: true, revoked: false });
    const state = await local.readState();
    assert.equal(state.peers.length, 0);
    assert.equal(state.tombstones.length, 1);
    assert.equal(state.tombstones[0].origin, remote.base);
    assert.equal(state.tombstones[0].bridgeToken, peer.bridgeToken, "retried once it is back");
  },
);

test("threads and Mates alerts use paired peer sessions", { timeout: 20_000 }, async (t) => {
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
        threads: ["t-local", "t-archived"].map((id) => ({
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
      },
    }),
    { mode: 0o600 },
  );
  const origin = "https://mobile.test:8443";
  const hook = join(directory, "push-hook.mjs");
  await writeFile(
    hook,
    `
    import webpush from ${JSON.stringify(import.meta.resolve("web-push"))};
    import { appendFileSync } from "node:fs";
    webpush.sendNotification = async (sub, payload) => {
      appendFileSync(new URL("./sent.jsonl", import.meta.url), JSON.stringify({endpoint: sub.endpoint, payload: JSON.parse(payload)}) + "\\n");
    };
  `,
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      pathToFileURL(hook).href,
      fileURLToPath(new URL("../server.mjs", import.meta.url)),
    ],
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

  await t.test(
    "Mates subscribes peers on demand and delivers once to its own endpoint",
    async () => {
      const headers = {
        Cookie: `synara-mobile=${token}`,
        Origin: origin,
        "Content-Type": "application/json",
      };
      const api = (path, data) =>
        fetch(new URL(path, url), {
          headers,
          ...(data ? { method: "POST", body: JSON.stringify(data) } : {}),
        });
      const status = async (query = "") => (await api("status" + query)).json();
      const keys = { p256dh: "A".repeat(87), auth: "A".repeat(22) };
      const synara = { endpoint: "https://web.push.apple.com/synara", keys };
      const mates = { endpoint: "https://web.push.apple.com/mates", keys };
      const [events] = peerSockets.clients;
      assert.equal((await api("subscribe", synara)).status, 200);
      assert.equal((await api("subscribe?app=mates", synara)).status, 409);
      assert.equal((await api("test?app=mates", {})).status, 409);
      const subscribed = once(events, "message");
      assert.equal((await api("subscribe?app=mates", mates)).status, 200);
      assert.equal(String((await subscribed)[0]), "mates.subscribe");
      const current = await status("?app=mates");
      assert.equal(current.app, "mates");
      assert.equal(current.subscribed, true);
      assert.equal((await api("subscribe", mates)).status, 409);
      const frame = JSON.stringify({
        id: "mates:" + "c".repeat(64),
        kind: "mates",
        mateId: "m1",
        body: "secret",
        url: "/mobile",
      });
      events.send(frame);
      events.send(frame);
      for (let i = 0; i < 100 && !(await status("?app=mates")).lastPushAt; i++)
        await new Promise((r) => setTimeout(r, 10));
      assert.ok((await status("?app=mates")).lastPushAt);
      assert.equal((await status()).lastPushAt, undefined);
      const sent = (await readFile(join(directory, "sent.jsonl"), "utf8")).trim().split("\n");
      assert.equal(sent.length, 1);
      assert.ok(!sent[0].includes("secret"));
      const { endpoint, payload } = JSON.parse(sent[0]);
      assert.equal(endpoint, mates.endpoint);
      assert.equal(payload.url, "/mates/host/peer-1?to=%2Fmates%3Fmate%3Dm1");
      const open = await fetch(new URL(payload.url, url), { headers, redirect: "manual" });
      assert.equal(open.headers.get("location"), "/mates?mate=m1");
      assert.match(open.headers.get("set-cookie"), /^synara-host=peer-1;/);
      const unsubscribed = once(events, "message");
      assert.equal((await api("unsubscribe?app=mates", {})).status, 200);
      assert.equal(String((await unsubscribed)[0]), "mates.unsubscribe");
      assert.equal((await status("?app=mates")).subscribed, false);
      assert.equal((await status()).subscribed, true);
    },
  );
});
test(
  "expired peer is not renewed silently",
  { timeout: 30_000, skip: process.platform === "win32" && "admin pipe needs the token" },
  async (t) => {
    const token = "fixture-expiring-session";
    const remote = await startTailnetCompanion(t, {
      devices: [
        {
          id: "hub-phone",
          tokenHash: createHash("sha256").update(token).digest("hex"),
          kind: "phone",
          name: "Hub",
          expiresAt: Date.now() + 1500,
          preferences: { completed: true, failed: true, approval: true, input: true },
        },
      ],
    });
    const handshake = (cookie) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(remote.base.replace("http:", "ws:") + "/mobile/events", {
          headers: { Cookie: `synara-mobile=${cookie}`, Origin: remote.origin },
        });
        ws.on("open", () => {
          ws.terminate();
          resolve({ status: 101 });
        });
        ws.on("unexpected-response", (request, response) => {
          let raw = "";
          response.on("data", (chunk) => (raw += chunk));
          response.on("end", () => {
            request.destroy();
            resolve({ status: response.statusCode, body: raw });
          });
        });
        ws.on("error", reject);
      });
    let expired;
    for (let i = 0; i < 100; i++) {
      expired = await handshake(token);
      if (expired.status !== 101) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    // The issuer tells an expired session (401) from an unknown one (403).
    assert.deepEqual(expired, { status: 401, body: '{"reason":"expired"}' });
    assert.equal((await handshake("never-issued")).status, 403);

    // The computer holding that session marks it expired and stops there.
    const local = await startTailnetCompanion(t, {
      peers: [
        {
          id: "remote",
          name: "Remote",
          origin: remote.base,
          token,
          expiresAt: Date.now() + 86400_000,
        },
      ],
    });
    let listed;
    for (let i = 0; i < 100; i++) {
      listed = (await local.admin("/peers", "GET")).body.peers[0];
      if (listed.expired) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(listed.expired, true, local.output());
    assert.equal(listed.online, false);
    const [peer] = (await local.readState()).peers;
    assert.equal(peer.token, token, "no new session without the owner");
    assert.equal((await remote.readState()).pendingPeers, undefined, "no renewal request sent");
    // Off the tailnet, renewing means a new owner code.
    assert.equal((await local.admin("/peers/renew", "POST", { id: "remote" })).status, 409);
    assert.equal((await local.admin("/peers/renew", "POST", { id: "nope" })).status, 404);
  },
);
test(
  "local bridge needs loopback and the secret, then relays frames both ways",
  { timeout: 20_000 },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-mobile-bridge-test-");
    const peerServer = http.createServer((_req, res) => res.writeHead(404).end());
    const peerWss = new WebSocketServer({ noServer: true });
    const peerUpgrades = [];
    const peerUrls = [];
    const peerClosed = [];
    peerServer.on("upgrade", (req, socket, head) => {
      const path = req.url.split("?")[0];
      if (path !== "/mobile/peer/ws" && path !== "/mobile/peer/ws/bootstrap")
        return socket.destroy();
      peerUpgrades.push(req.headers);
      peerUrls.push(req.url);
      peerWss.handleUpgrade(req, socket, head, (ws) => {
        ws.send("from-peer");
        ws.on("message", (data, binary) =>
          String(data) === "close-me" ? ws.close(4001, "done") : ws.send(data, { binary }),
        );
        ws.on("close", (code) => peerClosed.push(code));
      });
    });
    peerServer.listen(0, "127.0.0.1");
    await once(peerServer, "listening");
    const peerOrigin = `http://127.0.0.1:${peerServer.address().port}`;
    const reservation = http.createServer().listen(0, "127.0.0.1");
    await once(reservation, "listening");
    const port = reservation.address().port;
    await new Promise((r) => reservation.close(r));
    const secret = "s".repeat(43);
    const secretFile = join(directory, "bridge-secret");
    await writeFile(secretFile, `${secret}\n`, { mode: 0o600 });
    await writeFile(
      join(directory, "state.json"),
      JSON.stringify({
        version: 1,
        devices: [],
        outbox: [],
        checkpoint: null,
        peers: [
          {
            id: "peer-1",
            name: "Peer fixture",
            origin: peerOrigin,
            token: "peer-device-fixture",
            bridgeToken: "bridge-fixture",
            expiresAt: Date.now() + 86400_000,
          },
        ],
      }),
      { mode: 0o600 },
    );
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../server.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          SYNARA_MOBILE_HOME: directory,
          SYNARA_MOBILE_ORIGIN: "https://mobile.test:8443",
          SYNARA_MOBILE_UPSTREAM: peerOrigin,
          SYNARA_MOBILE_PORT: String(port),
          SYNARA_MOBILE_BRIDGE_SECRET_FILE: secretFile,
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
      for (const ws of peerWss.clients) ws.terminate();
      peerWss.close();
      peerServer.closeAllConnections();
      await new Promise((r) => peerServer.close(r));
      await rm(directory, { recursive: true, force: true });
    });
    for (let i = 0; ; i++) {
      if (child.exitCode !== null || i >= 400) assert.fail(output);
      try {
        await fetch(`http://127.0.0.1:${port}/mobile/api/status`);
        break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    const open = (path, headers = {}) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
      ws.on("error", () => {});
      return new Promise((resolve) => {
        // Listen before `open` resolves: the peer greets right away.
        const firstMessage = new Promise((r) => ws.once("message", (data) => r([data])));
        ws.once("open", () => resolve({ ws, firstMessage }));
        ws.once("unexpected-response", (_req, response) => {
          response.resume();
          ws.terminate();
          resolve(response.statusCode);
        });
      });
    };
    const withSecret = { "x-synara-bridge-secret": secret };
    // Without the secret, or not from the desktop on loopback, the route refuses.
    assert.equal(await open("/mobile/bridge/peer-1/ws"), 401);
    assert.equal(
      await open("/mobile/bridge/peer-1/ws", { "x-synara-bridge-secret": "s".repeat(42) }),
      401,
    );
    assert.equal(
      await open("/mobile/bridge/peer-1/ws", { ...withSecret, Host: "mobile.test:8443" }),
      403,
    );
    assert.equal(
      await open("/mobile/bridge/peer-1/ws", { ...withSecret, "x-forwarded-for": "203.0.113.9" }),
      403,
    );
    assert.equal(
      await open("/mobile/bridge/peer-1/ws", { ...withSecret, Origin: "https://evil.test" }),
      403,
    );
    assert.equal(await open("/mobile/bridge/unknown/ws", withSecret), 404);
    assert.equal(await open("/mobile/bridge/peer-1/x/ws", withSecret), 404);
    assert.equal(peerUpgrades.length, 0, "refusals never reach the peer");
    // With the secret, frames pass both ways on the peer's own bridge route.
    const bridged = await open("/mobile/bridge/peer-1/ws", {
      ...withSecret,
      Cookie: "synara-mobile=local-phone",
      "x-synara-session-scope": "owner",
    });
    assert.equal(typeof bridged, "object", output);
    assert.equal(String((await bridged.firstMessage)[0]), "from-peer");
    const forwarded = peerUpgrades.at(-1);
    assert.equal(forwarded.cookie, "synara-bridge=bridge-fixture");
    assert.equal(forwarded["x-synara-peer-route"], "tailnet");
    assert.equal(forwarded.origin, peerOrigin);
    assert.equal(forwarded.host, new URL(peerOrigin).host);
    assert.equal(forwarded["x-synara-bridge-secret"], undefined);
    assert.equal(forwarded["x-synara-session-scope"], undefined);
    // A backend link without an attestation reaches the peer as an agent (BOTN-D09).
    assert.equal(forwarded["x-synara-peer-actor"], "agent");
    const echo = once(bridged.ws, "message");
    bridged.ws.send(Buffer.from([1, 2, 3]), { binary: true });
    const [data, binary] = await echo;
    assert.equal(binary, true);
    assert.deepEqual([...data], [1, 2, 3]);
    // Closing carries an explicit code across, in both directions.
    const closed = once(bridged.ws, "close");
    bridged.ws.send("close-me");
    assert.equal((await closed)[0], 4001);
    const second = await open("/mobile/bridge/peer-1/ws", withSecret);
    await second.firstMessage;
    const peerSawClose = peerClosed.length;
    second.ws.close(1000);
    await once(second.ws, "close");
    for (let i = 0; peerClosed.length === peerSawClose && i < 200; i++)
      await new Promise((r) => setTimeout(r, 10));
    assert.equal(peerClosed.at(-1), 1000);
    // The backend's attested actor is carried on, re-checked: only the exact `human` survives.
    for (const [presented, expected] of [
      ["human", "human"],
      ["agent", "agent"],
      ["owner", "agent"],
    ]) {
      const attested = await open("/mobile/bridge/peer-1/ws", {
        ...withSecret,
        "x-synara-peer-actor": presented,
      });
      await attested.firstMessage;
      assert.equal(peerUpgrades.at(-1)["x-synara-peer-actor"], expected, presented);
      attested.ws.terminate();
    }
    // The feature link carries only the compatibility query on; the bootstrap link none (DEV-51).
    const negotiated = await open(
      "/mobile/bridge/peer-1/ws?x-synara-client-build=0.0.0&x-synara-server-instance=fixture&token=forged",
      withSecret,
    );
    await negotiated.firstMessage;
    assert.equal(
      peerUrls.at(-1),
      "/mobile/peer/ws?x-synara-client-build=0.0.0&x-synara-server-instance=fixture",
    );
    negotiated.ws.terminate();
    const bootstrap = await open(
      "/mobile/bridge/peer-1/ws/bootstrap?x-synara-client-build=0.0.0",
      withSecret,
    );
    await bootstrap.firstMessage;
    assert.equal(peerUrls.at(-1), "/mobile/peer/ws/bootstrap");
    assert.equal(peerUpgrades.at(-1).cookie, "synara-bridge=bridge-fixture");
    bootstrap.ws.terminate();
    // Peer link states reach the backend through the same gate (DEV-30).
    assert.equal(await open("/mobile/bridge/events"), 401);
    assert.equal(
      await open("/mobile/bridge/events", { ...withSecret, "x-forwarded-for": "203.0.113.9" }),
      403,
    );
    const events = await open("/mobile/bridge/events", withSecret);
    assert.equal(typeof events, "object", output);
    const snapshot = JSON.parse(String((await events.firstMessage)[0]));
    assert.equal(snapshot.type, "peer.snapshot");
    assert.deepEqual(
      snapshot.peers.map(({ peerId }) => peerId),
      ["peer-1"],
    );
    // This fixture refuses `/mobile/events`, so the link is never online.
    assert.ok(
      ["connecting", "offline", "reconnecting"].includes(snapshot.peers[0].state),
      snapshot.peers[0].state,
    );
    events.ws.terminate();
  },
);
