import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import { startVpsTunnel, vpsTunnelArguments } from "./vps-tunnel.mjs";

const configuration = {
  version: 1,
  publicOrigin: "https://macbook.example.com",
  tunnelUrl: "https://synara.traphub.xyz/tunnel",
  fingerprint: Buffer.alloc(32, 4).toString("base64"),
  auth: `macbook:${"s".repeat(43)}`,
  reversePort: 62001,
};

function fakeChild() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    kill: () => assert.fail("must close stdin, not kill an unverified PID"),
  });
}

test("Chisel is pinned and forwards only the assigned loopback ports without argv credentials", () => {
  const args = vpsTunnelArguments(configuration);
  assert.deepEqual(args, [
    "client",
    "--fingerprint",
    configuration.fingerprint,
    "--keepalive",
    "25s",
    "--max-retry-interval",
    "30s",
    configuration.tunnelUrl,
    "R:127.0.0.1:62001:127.0.0.1:58091",
  ]);
  assert.ok(!args.join(" ").includes(configuration.auth));
  assert.throws(() => vpsTunnelArguments(configuration, 65536), /Invalid local/);
  assert.throws(
    () => startVpsTunnel({ configuration, binaryPath: "relative/chisel" }),
    /provisioned/,
  );
});

test("the supervisor owns the runner through stdin and keeps authentication only in its environment", () => {
  const child = fakeChild();
  let invocation;
  const stop = startVpsTunnel({
    configuration,
    binaryPath: "/private/chisel",
    spawnProcess: (...args) => {
      invocation = args;
      return child;
    },
  });
  assert.equal(invocation[0], process.execPath);
  assert.equal(invocation[2].env.AUTH, configuration.auth);
  assert.equal(invocation[2].env.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(!invocation[1].join(" ").includes(configuration.auth));
  assert.equal(child.stdin.writableEnded, false);
  stop();
  stop();
  assert.equal(child.stdin.writableEnded, true);
});

test("the supervisor backs off after failure, cancels retries and hides child errors", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const children = [];
  const logs = [];
  const stop = startVpsTunnel({
    configuration,
    binaryPath: "/private/chisel",
    log: (message) => logs.push(message),
    spawnProcess: () => {
      const child = fakeChild();
      children.push(child);
      return child;
    },
  });
  t.after(stop);
  children[0].emit("error", new Error(configuration.auth));
  children[0].emit("close", 1);
  assert.equal(children.length, 1);
  t.mock.timers.tick(5000);
  assert.equal(children.length, 2);
  children[1].emit("close", 1);
  t.mock.timers.tick(9999);
  assert.equal(children.length, 2);
  stop();
  t.mock.timers.tick(60_000);
  assert.equal(children.length, 2);
  assert.ok(!logs.join(" ").includes(configuration.auth));
});

async function until(predicate, milliseconds = 5000) {
  const deadline = Date.now() + milliseconds;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for owned tunnel process");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

const quote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

test(
  "the runner refuses an unpinned Chisel version before opening a tunnel",
  { skip: process.platform === "win32" },
  (t) => {
    const directory = createPrivateFixtureDirectory("synara-vps-version-");
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const binary = join(directory, "chisel");
    writeFileSync(binary, "#!/bin/sh\nprintf '1.11.0\\n'\n");
    chmodSync(binary, 0o700);
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./vps-tunnel-runner.mjs", import.meta.url)), binary],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
  },
);

test(
  "a companion crash closes the runner and stops its Chisel child",
  { skip: process.platform === "win32" },
  async (t) => {
    const directory = createPrivateFixtureDirectory("synara-vps-lifetime-");
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const childEntry = join(directory, "fake-chisel.mjs");
    const pidFile = join(directory, "chisel.pid");
    writeFileSync(
      childEntry,
      `import {writeFileSync} from 'node:fs'; writeFileSync(process.env.TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    const binary = join(directory, "chisel");
    writeFileSync(
      binary,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '1.12.0\\n'; exit 0; fi\nexec ${quote(process.execPath)} ${quote(childEntry)} "$@"\n`,
    );
    chmodSync(binary, 0o700);
    const entry = join(directory, "companion.mjs");
    writeFileSync(
      entry,
      `import { startVpsTunnel } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("./vps-tunnel.mjs", import.meta.url))).href)}; startVpsTunnel({configuration:JSON.parse(process.env.TEST_CONFIG),binaryPath:process.env.TEST_BINARY}); setInterval(() => {}, 1000);`,
    );
    const companion = spawn(process.execPath, [entry], {
      env: {
        ...process.env,
        TEST_PID_FILE: pidFile,
        TEST_BINARY: binary,
        TEST_CONFIG: JSON.stringify(configuration),
      },
      stdio: "ignore",
    });
    let tunnelPid;
    t.after(() => {
      companion.kill("SIGKILL");
      if (tunnelPid && alive(tunnelPid)) process.kill(tunnelPid, "SIGKILL");
    });
    await until(() => existsSync(pidFile));
    tunnelPid = Number(readFileSync(pidFile, "utf8"));
    assert.equal(alive(tunnelPid), true);
    companion.kill("SIGKILL");
    await until(() => !alive(tunnelPid));
  },
);
