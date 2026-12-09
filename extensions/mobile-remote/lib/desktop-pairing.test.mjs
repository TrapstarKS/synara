import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adminAddress } from "./admin.mjs";
import { hash, defaults } from "./store.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import { writeVpsConnection } from "./vps-connection.mjs";

const sourceOrigin = "https://desktop.example.test";
const hubOrigin = "https://hub.example.test";
const hubToken = "paired-hub-device-token";
const otherHubToken = "other-hub-device-token";
const pairCode = (link) => new URLSearchParams(new URL(link).hash.slice(1)).get("pair");

async function availablePort() {
  const server = http.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function fixture(t, { configured = true, unavailablePeer = false, legacyHub = false } = {}) {
  const directory = createPrivateFixtureDirectory("synara-desktop-pair-");
  const sourceHome = createPrivateFixtureDirectory("synara-desktop-source-");
  const hubHome = createPrivateFixtureDirectory("synara-desktop-hub-");
  const sourcePort = await availablePort();
  const hubPort = await availablePort();
  const controlFile = join(directory, "bootstrap.json");
  const callsFile = join(directory, "bootstrap-calls.jsonl");
  const sourceClock = join(directory, "source-clock");
  const hubClock = join(directory, "hub-clock");
  const hook = join(directory, "hook.mjs");
  await Promise.all([
    writeFile(controlFile, JSON.stringify({ mode: "forward" })),
    writeFile(callsFile, ""),
    writeFile(sourceClock, "0"),
    writeFile(hubClock, "0"),
    writeFile(
      hook,
      `
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { readFileSync, appendFileSync } from "node:fs";
const execFile = childProcess.execFile;
childProcess.execFile = function (command, args, options, callback) {
  if (!String(command).toLowerCase().includes("tailscale")) return execFile(command, args, options, callback);
  queueMicrotask(() => callback(Object.assign(new Error("fixture offline"), { code: "ENOENT" })));
  return { kill() {} };
};
syncBuiltinESMExports();
const now = Date.now;
Date.now = () => now() + Number(readFileSync(process.env.TEST_CLOCK, "utf8"));
const fetch = globalThis.fetch;
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  if (!process.env.TEST_HUB_TARGET || url.origin !== process.env.TEST_HUB_ORIGIN) return fetch(input, options);
  appendFileSync(process.env.TEST_BOOTSTRAP_CALLS, JSON.stringify({ url: url.href, options }) + "\\n");
  let control = JSON.parse(readFileSync(process.env.TEST_BOOTSTRAP_CONTROL, "utf8"));
  while (control.mode === "hold") {
    await new Promise((resolve) => setTimeout(resolve, 10));
    control = JSON.parse(readFileSync(process.env.TEST_BOOTSTRAP_CONTROL, "utf8"));
  }
  if (control.url) return new Response(JSON.stringify({ url: control.url }), { status: 200 });
  const headers = new Headers(options.headers);
  headers.set("Host", url.host);
  return fetch(new URL(url.pathname + url.search, process.env.TEST_HUB_TARGET), { ...options, headers });
};
`,
    ),
  ]);
  if (configured)
    writeVpsConnection(sourceHome, {
      version: 1,
      publicOrigin: sourceOrigin,
      tunnelUrl: `${hubOrigin}/private-tunnel`,
      fingerprint: Buffer.alloc(32, 1).toString("base64"),
      auth: `fixture:${"s".repeat(32)}`,
      reversePort: 62001,
    });
  await writeFile(
    join(sourceHome, "state.json"),
    JSON.stringify({
      version: 1,
      devices: [
        { id: "hub", tokenHash: hash(hubToken), ...(legacyHub ? {} : { hubOrigin }) },
        {
          id: "other-hub",
          tokenHash: hash(otherHubToken),
          hubOrigin: "https://other-hub.example.test",
        },
      ].map((device) =>
        Object.assign(device, { expiresAt: Date.now() + 86400_000, preferences: defaults }),
      ),
      outbox: [],
      checkpoint: null,
    }),
    { mode: 0o600 },
  );
  await writeFile(
    join(hubHome, "state.json"),
    JSON.stringify({
      version: 1,
      devices: [],
      peers: [{ id: "desktop", name: "Desktop", origin: sourceOrigin, token: hubToken }],
      outbox: [],
      checkpoint: null,
    }),
    { mode: 0o600 },
  );
  const replaceFile = async (path, value) => {
    await writeFile(path + ".tmp", value);
    await rename(path + ".tmp", path);
  };
  const children = [];
  t.after(async () => {
    await replaceFile(controlFile, JSON.stringify({ mode: "forward" }));
    const exits = children.map(({ child }) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const exit = once(child, "exit");
      child.kill("SIGTERM");
      return exit;
    });
    await Promise.all(exits);
    await Promise.all(
      [directory, sourceHome, hubHome].map((path) => rm(path, { recursive: true, force: true })),
    );
  });
  const start = (home, port, origin, extra) => {
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL("../server.mjs", import.meta.url))],
      {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import=${pathToFileURL(hook).href}`,
          SYNARA_MOBILE_HOME: home,
          SYNARA_MOBILE_PORT: String(port),
          SYNARA_MOBILE_ORIGIN: origin,
          SYNARA_MOBILE_CHISEL_PATH: join(directory, "missing-chisel"),
          SYNARA_MOBILE_UPSTREAM: "http://127.0.0.1:9",
          SYNARA_MOBILE_HUB_PEERS: "",
          ...extra,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const value = { child, output: "" };
    child.stdout.on("data", (data) => (value.output += data));
    child.stderr.on("data", (data) => (value.output += data));
    children.push(value);
    const request = (path, data, token, extraHeaders = {}) =>
      fetch(`http://127.0.0.1:${port}${path}`, {
        method: data === undefined ? "GET" : "POST",
        headers: {
          Host: new URL(origin).host,
          Origin: origin,
          "Content-Type": "application/json",
          ...(token ? { Cookie: `synara-mobile=${token}` } : {}),
          ...extraHeaders,
        },
        ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      });
    const admin = async (path, data = {}) => {
      const { adminToken } = JSON.parse(await readFile(join(home, "state.json"), "utf8"));
      return new Promise((resolve, reject) => {
        const req = http.request(
          {
            socketPath: adminAddress(home),
            path,
            method: "POST",
            headers: adminToken ? { Authorization: `Bearer ${adminToken}` } : {},
          },
          (res) => {
            let raw = "";
            res.on("data", (chunk) => (raw += chunk));
            res.on("end", () => resolve({ status: res.statusCode, ...JSON.parse(raw) }));
          },
        );
        req.on("error", reject);
        req.end(JSON.stringify(data));
      });
    };
    return { request, admin, home };
  };
  const source = start(sourceHome, sourcePort, sourceOrigin, {
    SYNARA_MOBILE_HUB: "0",
    TEST_CLOCK: sourceClock,
    TEST_HUB_ORIGIN: hubOrigin,
    TEST_HUB_TARGET: `http://127.0.0.1:${hubPort}`,
    TEST_BOOTSTRAP_CONTROL: controlFile,
    TEST_BOOTSTRAP_CALLS: callsFile,
  });
  const hub = start(hubHome, hubPort, hubOrigin, {
    SYNARA_MOBILE_HUB: "1",
    TEST_CLOCK: hubClock,
    SYNARA_MOBILE_HUB_PEERS: JSON.stringify({
      [sourceOrigin]: `http://127.0.0.1:${unavailablePeer ? await availablePort() : sourcePort}`,
    }),
  });
  const waitFor = async (check) => {
    for (let attempt = 0; attempt < 200; attempt++) {
      for (const { child, output } of children) if (child.exitCode !== null) assert.fail(output);
      try {
        if (await check()) return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.fail(
      `Companions did not become ready: ${children.map((value) => value.output).join("\n")}`,
    );
  };
  await waitFor(async () => (await source.request("/mobile/api/status")).ok);
  await waitFor(async () => (await hub.request("/mobile/api/status")).ok);
  return {
    source,
    hub,
    waitFor,
    calls: async () =>
      (await readFile(callsFile, "utf8"))
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line)),
    control: (value) => replaceFile(controlFile, JSON.stringify(value)),
    advanceSource: (milliseconds) => replaceFile(sourceClock, String(milliseconds)),
    advanceHub: (milliseconds) => replaceFile(hubClock, String(milliseconds)),
  };
}

test(
  "desktop owner pairs through its configured hub without consuming the phone QR",
  { timeout: 15_000 },
  async (t) => {
    const { source, hub, calls } = await fixture(t, { legacyHub: true });
    const phone = await hub.admin("/pair");
    assert.equal((await source.request("/desktop-pair", {})).status, 401);
    const paired = await source.admin("/desktop-pair", {
      origin: "https://attacker.example.test",
      hubOrigin: "https://attacker.example.test",
      nonce: "attacker",
      url: "https://attacker.example.test/mobile",
    });
    assert.equal(paired.status, 200);
    assert.equal(new URL(paired.url).origin, hubOrigin);
    assert.match(pairCode(paired.url), /^[A-Za-z0-9_-]{43}$/);
    const [call] = await calls();
    assert.equal(call.url, `${hubOrigin}/mobile/api/desktop-pair`);
    assert.deepEqual(Object.keys(JSON.parse(call.options.body)).toSorted(), ["nonce", "origin"]);
    assert.equal(JSON.parse(call.options.body).origin, sourceOrigin);
    assert.equal(call.options.redirect, "error");
    const state = JSON.parse(await readFile(join(source.home, "state.json"), "utf8"));
    assert.equal(state.devices.find((device) => device.id === "hub").hubOrigin, hubOrigin);
    // A v1 device without `kind` stays a legacy owner; nothing backfills a role.
    assert.equal(state.devices.find((device) => device.id === "hub").kind, undefined);
    assert.equal(JSON.stringify(state).includes(JSON.parse(call.options.body).nonce), false);
    const desktop = await hub.request("/mobile/api/pair", {
      code: pairCode(paired.url),
      name: "Desktop browser",
    });
    assert.equal(desktop.status, 200);
    assert.match(desktop.headers.get("set-cookie"), /HttpOnly; Secure; SameSite=Strict/);
    const desktopToken = desktop.headers
      .get("set-cookie")
      .split(";")[0]
      .slice("synara-mobile=".length);
    const status = await (await hub.request("/mobile/api/status", undefined, desktopToken)).json();
    assert.equal(status.paired, true);
    assert.deepEqual(
      status.hosts.map(({ id, name }) => ({ id, name })),
      [{ id: "desktop", name: "Desktop" }],
    );
    assert.equal(
      (await hub.request("/mobile/api/pair", { code: pairCode(phone.url), name: "Phone" })).status,
      200,
    );
    assert.equal(
      (await hub.request("/mobile/api/pair", { code: pairCode(paired.url) })).status,
      401,
    );
  },
);

test(
  "desktop confirmation requires its live nonce, paired hub device, and configured origins",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t);
    await value.control({ mode: "hold" });
    const pending = value.source.admin("/desktop-pair");
    await value.waitFor(async () => (await value.calls()).length === 1);
    const { nonce } = JSON.parse((await value.calls())[0].options.body);
    const verify = (data, token = hubToken, headers) =>
      value.source.request("/mobile/api/desktop-pair/verify", data, token, headers);
    assert.equal((await verify({ nonce, hubOrigin }, null)).status, 403);
    assert.equal((await verify({ nonce, hubOrigin }, "unknown-device-token")).status, 403);
    assert.equal((await verify({ nonce, hubOrigin }, otherHubToken)).status, 403);
    assert.equal((await verify({ nonce, hubOrigin: "https://attacker.example.test" })).status, 403);
    assert.equal((await verify({ nonce: "x".repeat(43), hubOrigin })).status, 403);
    assert.equal(
      (await verify({ nonce, hubOrigin }, hubToken, { Origin: "https://attacker.example.test" }))
        .status,
      403,
    );
    for (const origin of [
      "https://attacker.example.test",
      `${sourceOrigin}/`,
      `${sourceOrigin}:443`,
    ]) {
      const unknown = await value.hub.request("/mobile/api/desktop-pair", {
        origin,
        nonce,
        callbackUrl: `${sourceOrigin}/mobile/api/desktop-pair/verify`,
      });
      assert.equal(unknown.status, 403);
      assert.equal((await unknown.json()).url, undefined);
    }
    const issued = await value.hub.request("/mobile/api/desktop-pair", {
      origin: sourceOrigin,
      nonce,
    });
    assert.equal(issued.status, 200);
    assert.equal(new URL((await issued.json()).url).origin, hubOrigin);
    assert.equal(
      (await value.hub.request("/mobile/api/desktop-pair", { origin: sourceOrigin, nonce })).status,
      403,
    );
    await value.control({ mode: "forward" });
    assert.equal((await pending).status, 400);
  },
);

test(
  "desktop challenges and browser tickets expire after thirty seconds",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t);
    await value.control({ mode: "hold" });
    const pending = value.source.admin("/desktop-pair");
    await value.waitFor(async () => (await value.calls()).length === 1);
    const { nonce } = JSON.parse((await value.calls())[0].options.body);
    await value.advanceSource(31_000);
    assert.equal(
      (await value.hub.request("/mobile/api/desktop-pair", { origin: sourceOrigin, nonce })).status,
      403,
    );
    await value.control({ mode: "forward" });
    assert.equal((await pending).status, 400);
    const phone = await value.hub.admin("/pair");
    const ticket = await value.source.admin("/desktop-pair");
    assert.equal(ticket.status, 200);
    await value.advanceHub(31_000);
    assert.equal(
      (await value.hub.request("/mobile/api/pair", { code: pairCode(ticket.url) })).status,
      401,
    );
    assert.equal(
      (await value.hub.request("/mobile/api/pair", { code: pairCode(phone.url) })).status,
      200,
    );
  },
);

test(
  "desktop bootstrap rejects caller redirects and fails closed for an unavailable configured peer",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t, { unavailablePeer: true });
    const unavailable = await value.source.admin("/desktop-pair");
    assert.equal(unavailable.status, 400);
    assert.equal(unavailable.url, undefined);
    const { nonce } = JSON.parse((await value.calls())[0].options.body);
    assert.equal(
      (
        await value.source.request(
          "/mobile/api/desktop-pair/verify",
          { nonce, hubOrigin },
          hubToken,
        )
      ).status,
      403,
    );
    assert.equal(
      (await value.hub.request("/mobile/api/pair", { code: "x".repeat(43) })).status,
      401,
    );
    for (const url of [
      "https://attacker.example.test/mobile#pair=" + "x".repeat(43),
      `${hubOrigin}/mobile?to=https://attacker.example.test#pair=${"x".repeat(43)}`,
      `${hubOrigin}/redirect#pair=${"x".repeat(43)}`,
      `https://user:password@hub.example.test/mobile#pair=${"x".repeat(43)}`,
    ]) {
      await value.control({ url });
      const rejected = await value.source.admin("/desktop-pair");
      assert.equal(rejected.status, 400);
      assert.equal(rejected.url, undefined);
    }
  },
);

test(
  "a source without VPS configuration cannot bootstrap an arbitrary hub",
  { timeout: 15_000 },
  async (t) => {
    const value = await fixture(t, { configured: false });
    const result = await value.source.admin("/desktop-pair", { hubOrigin, origin: sourceOrigin });
    assert.equal(result.status, 400);
    assert.equal(result.url, undefined);
    assert.deepEqual(await value.calls(), []);
    assert.equal(
      (
        await value.source.request("/mobile/api/desktop-pair", {
          origin: sourceOrigin,
          nonce: "x".repeat(43),
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await value.source.request(
          "/mobile/api/desktop-pair/verify",
          { hubOrigin, nonce: "x".repeat(43) },
          hubToken,
        )
      ).status,
      403,
    );
  },
);
