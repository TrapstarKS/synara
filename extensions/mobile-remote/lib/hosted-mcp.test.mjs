import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { hash, defaults } from "./store.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";

const token = `syn_mcp_v1_${"a".repeat(43)}`;
const peerToken = "paired-hub-secret";
const peerId = "fixture-mac";
const peerOrigin = "https://mac.example.test";
const origin = "https://hub.example.test";
const peerState = {
  version: 1,
  devices: [
    {
      id: "paired-hub",
      tokenHash: hash(peerToken),
      name: "Fixture hub",
      expiresAt: Date.now() + 60_000,
      preferences: defaults,
    },
  ],
  peers: [],
  outbox: [],
  checkpoint: null,
};

async function reservePort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function startCompanion(t, state, env) {
  const directory = createPrivateFixtureDirectory("synara-hosted-mcp-");
  await writeFile(join(directory, "state.json"), JSON.stringify(state), { mode: 0o600 });
  const port = await reservePort();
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
        SYNARA_MOBILE_ORIGIN: peerOrigin,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let output = "";
  child.stdout.on("data", (chunk) => (output += chunk));
  child.stderr.on("data", (chunk) => (output += chunk));
  t.after(async () => {
    child.kill("SIGTERM");
    if (child.exitCode === null) await once(child, "exit");
    assert.equal(output.includes(token), false);
    assert.equal(output.includes(peerToken), false);
    await rm(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}`;
  for (let attempt = 0; attempt < 200; attempt++) {
    if (child.exitCode !== null) assert.fail(output);
    try {
      if ((await fetch(base + "/mobile/api/status")).ok) return base;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`Companion did not start: ${output}`);
}

test(
  "hosted MCP crosses only the configured paired computer and preserves its external authority",
  { timeout: 30_000 },
  async (t) => {
    const requests = [];
    const upstream = http.createServer(async (req, res) => {
      if (req.url !== "/mcp/external") {
        res.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const input = JSON.parse(raw);
      requests.push({ url: req.url, headers: req.headers, input, raw });
      if (input.method === "fail") {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ secret: "private-error-detail" }));
        return;
      }
      if (input.method === "redirect") {
        res.writeHead(302, { Location: "https://untrusted.example/private" }).end();
        return;
      }
      if (input.method === "large") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: "x".repeat(2 * 1024 * 1024) }));
        return;
      }
      if (input.method === "notifications/initialized") {
        res.writeHead(202).end();
        return;
      }
      res.writeHead(req.headers.authorization === token.replace(/^/, "Bearer ") ? 200 : 401, {
        "Content-Type": "application/json",
        "Set-Cookie": "private=upstream-cookie",
        "X-Private-Header": "private-header",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: input.id, result: { method: input.method } }));
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    t.after(() => {
      upstream.closeAllConnections();
      upstream.close();
    });
    const peer = await startCompanion(t, peerState, {
      SYNARA_MOBILE_UPSTREAM: `http://127.0.0.1:${upstream.address().port}`,
      SYNARA_MOBILE_UPSTREAM_TOKEN: "desktop-owner-secret",
    });
    const hub = await startCompanion(
      t,
      {
        version: 1,
        devices: [],
        outbox: [],
        checkpoint: null,
        peers: [
          { id: peerId, origin: peerOrigin, token: peerToken, name: "Mac" },
          {
            id: "unmapped",
            origin: "https://unconfigured.example",
            token: peerToken,
            name: "Unknown",
          },
        ],
      },
      {
        SYNARA_MOBILE_HUB: "1",
        SYNARA_MOBILE_ORIGIN: origin,
        SYNARA_MOBILE_HUB_PEERS: JSON.stringify({ [peerOrigin]: peer }),
        SYNARA_MOBILE_UPSTREAM: "not-a-local-runtime",
      },
    );
    const endpoint = `${hub}/mcp/hosts/${peerId}`;
    const send = (
      path = endpoint,
      input = { jsonrpc: "2.0", id: 1, method: "tools/list" },
      headers = {},
    ) =>
      fetch(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: typeof input === "string" ? input : JSON.stringify(input),
        redirect: "manual",
      });

    for (const authorization of ["", "Bearer desktop-owner-secret", "Basic test"]) {
      assert.equal((await send(endpoint, undefined, { Authorization: authorization })).status, 401);
    }
    assert.equal(requests.length, 0);
    assert.equal((await send(`${hub}/mcp/hosts/unknown`)).status, 404);
    assert.equal((await send(`${hub}/mcp/hosts/unmapped`)).status, 404);
    assert.equal((await send(endpoint + "?to=https://evil.example")).status, 400);
    assert.equal((await send(endpoint + "/extra")).status, 404);
    assert.equal((await send(endpoint, undefined, { Origin: "https://evil.example" })).status, 403);
    assert.equal((await send(endpoint, undefined, { "Content-Type": "text/plain" })).status, 415);
    assert.equal((await send(endpoint, "not json")).status, 400);
    for (const method of ["GET", "DELETE", "PUT"]) {
      const response = await fetch(endpoint, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(response.status, 405);
      assert.equal(response.headers.get("allow"), "POST");
    }
    assert.equal(
      (await send(endpoint, JSON.stringify({ value: "x".repeat(1024 * 1024) }))).status,
      413,
    );
    const chunkedTooLarge = await new Promise((resolve, reject) => {
      const request = http.request(
        endpoint,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        },
        (response) => {
          response.resume();
          response.on("end", () => resolve(response.statusCode));
        },
      );
      request.on("error", reject);
      request.write('"');
      request.end("x".repeat(1024 * 1024));
    });
    assert.equal(chunkedTooLarge, 413);
    assert.equal(requests.length, 0, "rejected requests must not reach a computer");

    for (const method of ["tools/list", "tools/call"]) {
      const input = { jsonrpc: "2.0", id: 3, method, params: { name: "synara_read_task" } };
      const response = await send(endpoint, input, {
        Cookie: "private-browser-cookie=do-not-forward; synara-host=unmapped",
        "X-Forwarded-For": "198.51.100.1",
        "Tailscale-User-Login": "do-not-forward",
        "Mcp-Session-Id": "do-not-forward",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { jsonrpc: "2.0", id: 3, result: { method } });
      assert.equal(response.headers.get("set-cookie"), null);
      assert.equal(response.headers.get("x-private-header"), null);
      const sent = requests.at(-1);
      assert.deepEqual(sent.input, input);
      assert.equal(sent.headers.authorization, `Bearer ${token}`);
      assert.equal(sent.headers.cookie, undefined);
      assert.equal(sent.headers["x-forwarded-for"], undefined);
      assert.equal(sent.headers["tailscale-user-login"], undefined);
      assert.equal(sent.headers["mcp-session-id"], undefined);
      assert.equal(sent.url, "/mcp/external", "desktop owner tokens must not be added to the URL");
    }
    // BOT-88: the caller declaration in params._meta must reach the computer byte for byte.
    // Odd spacing and key order prove the hub forwards the raw body instead of re-serializing it.
    const withMeta =
      '{ "params": {"_meta": {"chat.agentes/caller": "eyJhbGciOiJIUzI1NiJ9.e30.c2ln", "x": [1, 2]},' +
      ' "name": "synara_read_task", "arguments": {}}, "method": "tools/call", "id": 4, "jsonrpc": "2.0" }';
    assert.equal((await send(endpoint, withMeta)).status, 200);
    assert.equal(requests.at(-1).raw, withMeta);
    const forbidden = await send(endpoint, undefined, {
      Authorization: `Bearer syn_mcp_v1_${"b".repeat(43)}`,
    });
    assert.equal(forbidden.status, 401, "the computer verifies credentials, not the hub");
    assert.equal((await send(endpoint, { method: "notifications/initialized" })).status, 202);
    for (const method of ["fail", "redirect", "large"]) {
      const failed = await send(endpoint, { method });
      assert.equal(failed.status, 503);
      assert.equal(failed.headers.get("location"), null);
      assert.equal((await failed.text()).includes("private-error-detail"), false);
    }
    assert.equal(
      (await send(`${peer}/mcp/external`)).status,
      401,
      "direct clients also need the hub pairing",
    );
    const incomplete = await new Promise((resolve, reject) => {
      const request = http.request(
        endpoint,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "Content-Length": "20",
          },
        },
        (response) => {
          response.resume();
          response.on("end", () => {
            request.destroy();
            resolve(response.statusCode);
          });
        },
      );
      request.on("error", reject);
      request.write("{");
    });
    assert.equal(incomplete, 408, "incomplete bodies have a bounded read deadline");

    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    const offline = await send();
    assert.equal(offline.status, 503);
    assert.match(await offline.text(), /Synara computer is unavailable/);
  },
);
