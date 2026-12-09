import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, rmSync, renameSync } from "node:fs";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import http from "node:http";
import { EventEmitter, once } from "node:events";
import { adminAddress } from "./admin.mjs";
import { discoverRuntimeUpstream, createUpstreamResolver } from "./desktop-upstream.mjs";
import {
  runWindowsCompanion,
  taskRestartCount,
  taskRestartIntervalMinutes,
  windowsTaskScript,
} from "./windows-service.mjs";
import { readBridgeSecret } from "./bridge.mjs";
import { isLockOwnerAlive } from "./process-lock.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import * as windows from "./windows.mjs";

test("Windows admin pipe is stable across path casing and isolated per home", () => {
  const first = adminAddress("C:\\Users\\Alice Smith\\.synara-mobile", "win32");
  assert.ok(first.startsWith("\\\\.\\pipe\\synara-mobile-"));
  assert.equal(first, adminAddress("c:\\users\\alice smith\\.synara-mobile", "win32"));
  assert.notEqual(first, adminAddress("C:\\Users\\Bob\\.synara-mobile", "win32"));
});

test("runtime discovery proves the live endpoint and follows credentials after a restart", async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-runtime-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const data = join(directory, "userdata");
  mkdirSync(data, { mode: 0o700 });
  const state = {
    version: 1,
    pid: process.pid,
    port: 4567,
    origin: "http://127.0.0.1:4567",
    desktopAuthToken: "a".repeat(48),
    externalMcpRuntimeSecret: "s".repeat(48),
  };
  const save = () =>
    writeFileSync(join(data, "server-runtime.json"), JSON.stringify(state), { mode: 0o600 });
  save();
  const fetchImpl = async (url, options) => {
    assert.equal(url.pathname, "/api/mcp/external/runtime-challenge");
    assert.equal(url.search, "");
    assert.ok(!JSON.stringify(options).includes(state.desktopAuthToken));
    const proof = createHmac("sha256", state.externalMcpRuntimeSecret)
      .update("synara.external-mcp.runtime\0")
      .update(options.headers["x-synara-runtime-challenge"])
      .digest("base64url");
    return { ok: true, json: async () => ({ proof }) };
  };
  const discover = () => discoverRuntimeUpstream({ desktopHome: directory, fetchImpl });
  const resolver = createUpstreamResolver({ discover });
  assert.equal((await resolver.resolve()).token, "a".repeat(48));
  state.desktopAuthToken = "b".repeat(48);
  save();
  resolver.invalidate();
  assert.equal((await resolver.resolve()).token, "b".repeat(48));
  state.origin = "http://localhost:4567";
  save();
  assert.equal((await discover()).origin, "http://localhost:4567");
  state.origin = "http://127.0.0.1:4567";
  save();
  await assert.rejects(
    discoverRuntimeUpstream({
      desktopHome: directory,
      fetchImpl: async () => ({ ok: true, json: async () => ({ proof: "x".repeat(43) }) }),
    }),
    /Cannot verify/,
  );
  state.origin = "http://example.com:4567";
  save();
  await assert.rejects(discover(), /loopback/);
  state.origin = "http://127.0.0.1:4567";
  delete state.desktopAuthToken;
  save();
  await assert.rejects(discover(), /updated Synara/);
  state.desktopAuthToken = "b".repeat(48);
  save();
  renameSync(data, join(directory, "dev"));
  assert.equal((await discover()).token, state.desktopAuthToken);
  mkdirSync(data, { mode: 0o700 });
  save();
  await assert.rejects(discover(), /Multiple Synara/);
});

test("failed asynchronous discovery is retried once its short negative cache expires", async () => {
  let calls = 0;
  let clock = 0;
  const resolver = createUpstreamResolver({
    discover: async () => {
      if (++calls === 1) throw new Error("offline");
      return { origin: "http://127.0.0.1:4567" };
    },
    failureCacheMs: 10,
    now: () => clock,
  });
  await assert.rejects(resolver.resolve(), /offline/);
  clock = 11;
  assert.equal((await resolver.resolve()).origin, "http://127.0.0.1:4567");
});

test("runtime waits for asynchronous ACL validation while status requests keep responding", async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-acl-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const data = join(directory, "userdata");
  const path = join(data, "server-runtime.json");
  mkdirSync(data, { mode: 0o700 });
  const state = {
    version: 1,
    pid: process.pid,
    port: 4567,
    origin: "http://127.0.0.1:4567",
    desktopAuthToken: "a".repeat(48),
    externalMcpRuntimeSecret: "s".repeat(48),
  };
  writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
  const validated = [];
  const gate = Promise.withResolvers();
  let proofRequests = 0;
  const options = {
    desktopHome: directory,
    platform: "win32",
    assertPrivatePaths: async (paths) => {
      validated.push(paths);
      await gate.promise;
    },
    fetchImpl: async (_url, request) => {
      proofRequests++;
      const proof = createHmac("sha256", state.externalMcpRuntimeSecret)
        .update("synara.external-mcp.runtime\0")
        .update(request.headers["x-synara-runtime-challenge"])
        .digest("base64url");
      return { ok: true, json: async () => ({ proof }) };
    },
  };
  const statusServer = http.createServer((_req, res) => res.end('{"paired":false}'));
  statusServer.listen(0, "127.0.0.1");
  await once(statusServer, "listening");
  t.after(() => {
    statusServer.closeAllConnections();
    statusServer.close();
    gate.resolve();
  });
  const pending = discoverRuntimeUpstream(options);
  assert.deepEqual(validated, [[data, path]], "validate the directory and file before reading");
  const status = await fetch(`http://127.0.0.1:${statusServer.address().port}/mobile/api/status`, {
    signal: AbortSignal.timeout(2000),
  });
  assert.equal(status.status, 200);
  await status.json();
  assert.equal(proofRequests, 0, "credentials cannot be used before the ACL check succeeds");
  gate.resolve();
  assert.equal((await pending).token, state.desktopAuthToken);

  // A denied ACL must win over even an unreadable credential file.
  writeFileSync(path, "invalid json", { mode: 0o600 });
  await assert.rejects(
    discoverRuntimeUpstream({
      ...options,
      assertPrivatePaths: async () => {
        throw new Error("ACL denied");
      },
    }),
    /ACL denied/,
  );
  assert.equal(proofRequests, 1);

  // A replacement during an asynchronous check must be validated on a later attempt.
  writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
  await assert.rejects(
    discoverRuntimeUpstream({
      ...options,
      assertPrivatePaths: async () => {
        renameSync(path, path + ".old");
        writeFileSync(path, JSON.stringify(state), { mode: 0o600 });
      },
    }),
    /runtime path changed/,
  );
  assert.equal(proofRequests, 1);
});

test("Windows ACL batch uses one bounded asynchronous process and preserves strict checks", async () => {
  const paths = ["C:\\Users\\Alice Smith\\.synara\\userdata", "C:\\literal'$()\\state.json"];
  let complete;
  let calls = 0;
  const pending = windows.assertPrivateWindowsPaths(paths, (command, args, options, done) => {
    calls++;
    assert.equal(command, "powershell.exe");
    assert.equal(options.timeout, 30_000);
    assert.equal(options.windowsHide, true);
    assert.deepEqual(JSON.parse(options.env.SYNARA_MOBILE_PRIVATE_PATHS), paths);
    const script = Buffer.from(args.at(-1), "base64").toString("utf16le");
    for (const guard of [
      "-LiteralPath",
      "ReparsePoint",
      "GetOwner",
      "DiscretionaryAcl",
      "GetAccessRules",
    ])
      assert.ok(script.includes(guard), guard);
    assert.ok(script.includes("S-1-5-18"));
    assert.ok(script.includes("S-1-5-32-544"));
    assert.ok(script.includes("$privatePaths = ConvertFrom-Json"));
    assert.ok(script.includes("foreach ($privatePath in $privatePaths)"));
    assert.ok(script.includes("$privatePath -isnot [string]"));
    assert.ok(!script.includes("@(ConvertFrom-Json"));
    assert.ok(!script.includes(paths[1]), "path values must never become PowerShell code");
    complete = done;
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls, 1);
  complete(null, "");
  await pending;
  const timeout = Object.assign(new Error("ACL process timed out"), { code: "ETIMEDOUT" });
  await assert.rejects(
    windows.assertPrivateWindowsPaths(paths, (_command, _args, _options, done) => done(timeout)),
    (error) => error === timeout,
  );
});

test("Windows login task checks ownership, stays unprivileged and never starts a backend", () => {
  const script = windowsTaskScript("install");
  assert.match(script, /Actions/);
  assert.match(script, /WorkingDirectory/);
  assert.match(script, /LogonType Interactive -RunLevel Limited/);
  assert.match(script, /ExecutionTimeLimit \(\[TimeSpan\]::Zero\)/);
  // A failed run keeps retrying instead of staying down until the next logon.
  assert.equal(taskRestartCount, 999);
  assert.equal(taskRestartIntervalMinutes, 1);
  assert.match(script, /-RestartCount 999 -RestartInterval \(New-TimeSpan -Minutes 1\)/);
  assert.doesNotMatch(script, /apps\/server|Stop-Process|taskkill/);
  assert.throws(() => windowsTaskScript("oops"));
});

function serviceFixture({ pid, killTree } = {}) {
  const runtime = Object.assign(new EventEmitter(), {
    execPath: process.execPath,
    env: { SYNARA_MOBILE_ORIGIN: "https://computer.example.test" },
  });
  const child = Object.assign(new EventEmitter(), {
    exitCode: null,
    signalCode: null,
    stdin: Object.assign(new EventEmitter(), {
      end: () => {
        fixture.ended++;
      },
    }),
    pid,
    kill: () => {
      fixture.killed++;
    },
  });
  const fixture = { runtime, child, ended: 0, killed: 0, invocation: null, trees: [] };
  fixture.run = (entry) =>
    runWindowsCompanion(entry, {
      runtime,
      killTree: (treePid) => {
        fixture.trees.push(treePid);
        return killTree ? killTree(treePid) : false;
      },
      spawnProcess: (...args) => {
        fixture.invocation = args;
        return child;
      },
    });
  return fixture;
}

test("Windows service owns a server-entry child whose lock remains recognizable", async () => {
  const fixture = serviceFixture();
  const entry = join(process.cwd(), "server.mjs");
  const pending = fixture.run(entry);
  const [executable, args, options] = fixture.invocation;
  assert.equal(executable, process.execPath);
  assert.deepEqual(args, [entry]);
  assert.deepEqual(options.env, {
    ...fixture.runtime.env,
    SYNARA_MOBILE_PARENT_STDIN: "1",
  });
  assert.deepEqual(options.stdio, ["pipe", "inherit", "inherit"]);
  assert.equal(options.windowsHide, true);
  assert.equal(
    isLockOwnerAlive(
      { pid: 762, entryPath: entry },
      { entryPath: entry, kill: () => {}, getProcessCommand: () => `"${executable}" "${args[0]}"` },
    ),
    true,
  );
  fixture.child.exitCode = 0;
  fixture.child.emit("close", 0, null);
  await pending;
  assert.equal(fixture.runtime.eventNames().length, 0);
});

test("Windows service closes child stdin before escalating only its owned child", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = serviceFixture();
  const pending = fixture.run(join(process.cwd(), "server.mjs"));
  fixture.runtime.emit("SIGTERM");
  assert.equal(fixture.ended, 1);
  assert.equal(fixture.killed, 0);
  t.mock.timers.tick(5_000);
  assert.equal(fixture.killed, 1);
  fixture.child.signalCode = "SIGTERM";
  fixture.child.emit("close", null, "SIGTERM");
  await pending;
  assert.equal(fixture.runtime.eventNames().length, 0);
});

test("Windows service propagates child spawn errors and failed exits", async () => {
  const spawnFailure = serviceFixture();
  const failedSpawn = spawnFailure.run(join(process.cwd(), "server.mjs"));
  spawnFailure.child.emit("error", new Error("spawn failed"));
  await assert.rejects(failedSpawn, /spawn failed/);
  assert.equal(spawnFailure.runtime.eventNames().length, 0);
  const exitFailure = serviceFixture();
  const failedExit = exitFailure.run(join(process.cwd(), "server.mjs"));
  exitFailure.child.exitCode = 1;
  exitFailure.child.emit("close", 1, null);
  await assert.rejects(failedExit, /Mobile companion exited \(1\)/);
  assert.equal(exitFailure.runtime.eventNames().length, 0);
});

test("Windows service exit cleans up only a live owned child", async () => {
  const fixture = serviceFixture();
  const pending = fixture.run(join(process.cwd(), "server.mjs"));
  fixture.runtime.emit("exit");
  assert.equal(fixture.killed, 1);
  fixture.child.exitCode = 0;
  fixture.child.emit("close", 0, null);
  await pending;
  fixture.runtime.emit("exit");
  assert.equal(fixture.killed, 1);
});

test("Windows service escalates through the owned process tree so Chisel is not orphaned", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fixture = serviceFixture({ pid: 4242, killTree: () => true });
  const pending = fixture.run(join(process.cwd(), "server.mjs"));
  fixture.runtime.emit("SIGTERM");
  assert.deepEqual(fixture.trees, []);
  t.mock.timers.tick(5_000);
  assert.deepEqual(fixture.trees, [4242]);
  assert.equal(fixture.killed, 0, "a stopped tree needs no direct kill");
  fixture.child.exitCode = 1;
  fixture.child.emit("close", 1, null);
  await pending;
  fixture.runtime.emit("exit");
  assert.deepEqual(fixture.trees, [4242], "never signal a child that already closed");
});

test("Windows service falls back to a direct kill when the tree stop fails", async () => {
  const fixture = serviceFixture({ pid: 4242, killTree: () => false });
  const pending = fixture.run(join(process.cwd(), "server.mjs"));
  fixture.runtime.emit("exit");
  assert.deepEqual(fixture.trees, [4242]);
  assert.equal(fixture.killed, 1);
  fixture.child.signalCode = "SIGTERM";
  fixture.child.emit("close", null, "SIGTERM");
  await assert.rejects(pending, /Mobile companion exited \(SIGTERM\)/);
});

function denyTaskkill() {
  throw new Error("Access is denied");
}

test("Windows tree kill uses the system taskkill, never PATH, with a bounded timeout", () => {
  const calls = [];
  const env = { SystemRoot: "D:\\Win", PATH: "C:\\evil" };
  assert.equal(
    windows.killWindowsProcessTree(77, { env, run: (...args) => calls.push(args) }),
    true,
  );
  const [command, args, options] = calls[0];
  assert.equal(command, "D:\\Win\\System32\\taskkill.exe");
  assert.deepEqual(args, ["/pid", "77", "/T", "/F"]);
  assert.equal(options.windowsHide, true);
  assert.equal(options.timeout, 5_000);
  assert.deepEqual(options.env, { SystemRoot: "D:\\Win", WINDIR: "D:\\Win" });
  assert.equal(windows.windowsTaskkillPath({}), "C:\\Windows\\System32\\taskkill.exe");
  assert.equal(windows.killWindowsProcessTree(77, { env, run: denyTaskkill }), false);
  assert.equal(windows.killWindowsProcessTree(0, { env, run: () => calls.push("x") }), false);
  assert.equal(calls.length, 1, "an invalid pid never reaches taskkill");
});

test("Windows bridge secret is read only after an asynchronous ACL check of its directory and file", async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-bridge-secret-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "secret");
  writeFileSync(path, `${"k".repeat(43)}\n`, { mode: 0o600 });
  const checked = [];
  let allow = false;
  const assertPrivatePaths = async (paths) => {
    checked.push(paths);
    if (!allow) throw new Error("Private path is accessible by other users");
  };
  const read = () => readBridgeSecret(path, { platform: "win32", assertPrivatePaths });
  assert.equal(await read(), null, "a secret readable by others is never trusted");
  allow = true;
  assert.equal(await read(), "k".repeat(43), "a failed check is retried");
  assert.equal(await read(), "k".repeat(43));
  assert.deepEqual(checked, [
    [directory, path],
    [directory, path],
  ]);
  assert.equal(
    await readBridgeSecret(path, {
      platform: "darwin",
      assertPrivatePaths: async () => assert.fail("POSIX relies on the 0600 file"),
    }),
    "k".repeat(43),
  );
});
