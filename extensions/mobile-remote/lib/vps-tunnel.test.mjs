import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import {
  nativeSshPath,
  sshTunnelArguments,
  startVpsTunnel,
  tunnelLogLine,
  vpsTunnelArguments,
} from "./vps-tunnel.mjs";
import { sshFixture } from "./vps-ssh-fixture.mjs";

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
    stderr: new PassThrough(),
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

test("the supervisor owns the runner through stdin and sends authentication only on that pipe", () => {
  const child = fakeChild();
  const previousAuth = process.env.AUTH;
  process.env.AUTH = "inherited-secret";
  let sent = "";
  child.stdin.on("data", (chunk) => (sent += chunk));
  let invocation;
  const stop = startVpsTunnel({
    configuration,
    binaryPath: "/private/chisel",
    spawnProcess: (...args) => {
      invocation = args;
      return child;
    },
  });
  if (previousAuth === undefined) delete process.env.AUTH;
  else process.env.AUTH = previousAuth;
  assert.equal(invocation[0], process.execPath);
  assert.equal(invocation[2].env.AUTH, undefined);
  assert.deepEqual(invocation[2].stdio, ["pipe", "ignore", "pipe"]);
  assert.equal(sent, `${configuration.auth}\n`);
  assert.equal(invocation[2].env.ELECTRON_RUN_AS_NODE, "1");
  assert.ok(!invocation[1].join(" ").includes(configuration.auth));
  assert.equal(child.stdin.writableEnded, false);
  stop();
  stop();
  assert.equal(child.stdin.writableEnded, true);
});

test("native SSH selects system executables and enforces pinned non-interactive forwarding", (t) => {
  assert.equal(
    nativeSshPath("win32", { SystemRoot: "C:\\Windows" }),
    "C:\\Windows\\System32\\OpenSSH\\ssh.exe",
  );
  assert.equal(nativeSshPath("linux", {}), "/usr/bin/ssh");
  assert.equal(nativeSshPath("darwin", { SYNARA_MOBILE_SSH_PATH: "/private/ssh" }), "/private/ssh");
  assert.throws(() => nativeSshPath("win32", { SYNARA_MOBILE_SSH_PATH: "relative.exe" }));
  const directory = createPrivateFixtureDirectory("synara ssh test ");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const input = { ...configuration, ssh: sshFixture };
  const files = { privateKey: join(directory, "key"), knownHosts: join(directory, "known_hosts") };
  const args = sshTunnelArguments(input, files, 58092);
  assert.deepEqual(args.slice(0, 3), ["-NT", "-F", "none"]);
  for (const option of [
    "-NT",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oIdentitiesOnly=yes",
    "-oExitOnForwardFailure=yes",
    "-oServerAliveInterval=25",
    "-oServerAliveCountMax=3",
    "-oUpdateHostKeys=no",
  ])
    assert.ok(args.includes(option));
  assert.ok(args.includes(`-oUserKnownHostsFile=${JSON.stringify(files.knownHosts)}`));
  assert.ok(args.includes(`-oGlobalKnownHostsFile=${JSON.stringify(files.knownHosts)}`));
  assert.equal(args.at(-2), "-R127.0.0.1:62001:127.0.0.1:58092");
  assert.equal(args.at(-1), "synara-test@vps.example.test");
  assert.ok(!args.join(" ").includes(sshFixture.privateKey));
  assert.throws(() => startVpsTunnel({ configuration: input }), /private mobile directory/);
  const child = fakeChild();
  let invocation;
  const previousAuth = process.env.AUTH;
  process.env.AUTH = "inherited-secret";
  let stop;
  try {
    stop = startVpsTunnel({
      configuration: input,
      directory,
      spawnProcess: (...values) => {
        invocation = values;
        return child;
      },
    });
  } finally {
    if (previousAuth === undefined) delete process.env.AUTH;
    else process.env.AUTH = previousAuth;
  }
  assert.equal(invocation[1][1], "--ssh");
  assert.equal(invocation[2].env.AUTH, undefined);
  assert.ok(!JSON.stringify(invocation).includes(sshFixture.privateKey));
  assert.equal(readFileSync(join(directory, "vps-ssh-key"), "utf8"), sshFixture.privateKey);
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

test("tunnel stderr reaches the log without credentials or private paths", async () => {
  const child = fakeChild();
  const logs = [];
  const stop = startVpsTunnel({
    configuration,
    binaryPath: "/private/chisel",
    directory: "/private/mobile",
    log: (message) => logs.push(message),
    spawnProcess: () => child,
  });
  child.stderr.write("client: Connection error: dial tcp: i/o timeout\n");
  child.stderr.write(`client: using ${configuration.auth.split(":")[1]}\n`);
  child.stderr.write("client: Authentication failed\n");
  child.stderr.end("load key /private/mobile/vps-ssh-key failed\n");
  await new Promise((resolve) => setImmediate(resolve));
  stop();
  assert.deepEqual(logs, [
    "VPS tunnel: client: Connection error: dial tcp: i/o timeout",
    "VPS tunnel: load key <private>/vps-ssh-key failed",
  ]);
  assert.equal(tunnelLogLine("  \u001b[31m  ", {}), undefined);
  assert.equal(tunnelLogLine("x".repeat(400)).length, "VPS tunnel: ".length + 300);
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
  "the SSH runner rejects another executable before opening a connection",
  { skip: process.platform === "win32" },
  (t) => {
    const directory = createPrivateFixtureDirectory("synara-ssh-version-");
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const binary = join(directory, "ssh");
    const connected = join(directory, "connected");
    writeFileSync(
      binary,
      `#!/bin/sh\nif [ "$1" = "-V" ]; then printf 'OtherSSH_9.5\\n' >&2; exit 0; fi\nprintf connected > ${quote(connected)}\n`,
    );
    chmodSync(binary, 0o700);
    const result = spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./vps-tunnel-runner.mjs", import.meta.url)), "--ssh", binary],
      { encoding: "utf8" },
    );
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.equal(result.stderr, "");
    assert.equal(existsSync(connected), false);
  },
);

for (const transport of ["Chisel", "OpenSSH"])
  test(
    `a companion crash closes the runner and stops its ${transport} child`,
    { skip: process.platform === "win32" },
    async (t) => {
      const directory = createPrivateFixtureDirectory("synara-vps-lifetime-");
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const childEntry = join(directory, "fake-tunnel.mjs");
      const pidFile = join(directory, "tunnel.pid");
      const authFile = join(directory, "tunnel.auth");
      const logFile = join(directory, "companion.log");
      writeFileSync(
        childEntry,
        `import {writeFileSync} from 'node:fs'; console.error('client: Connection error: refused'); writeFileSync(process.env.TEST_AUTH_FILE, process.env.AUTH ?? ''); writeFileSync(process.env.TEST_PID_FILE, String(process.pid)); setInterval(() => {}, 1000);`,
      );
      const binary = join(directory, "tunnel");
      writeFileSync(
        binary,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then printf '1.12.0\\n'; exit 0; fi\nif [ "$1" = "-V" ]; then printf 'OpenSSH_9.5p2\\n' >&2; exit 0; fi\nexec ${quote(process.execPath)} ${quote(childEntry)} "$@"\n`,
      );
      chmodSync(binary, 0o700);
      const entry = join(directory, "companion.mjs");
      writeFileSync(
        entry,
        `import { appendFileSync } from 'node:fs'; import { startVpsTunnel } from ${JSON.stringify(pathToFileURL(fileURLToPath(new URL("./vps-tunnel.mjs", import.meta.url))).href)}; startVpsTunnel({configuration:JSON.parse(process.env.TEST_CONFIG),binaryPath:process.env.TEST_BINARY,directory:process.env.TEST_DIRECTORY,log:(m)=>appendFileSync(process.env.TEST_LOG_FILE,m+'\\n')}); setInterval(() => {}, 1000);`,
      );
      const companion = spawn(process.execPath, [entry], {
        env: {
          ...process.env,
          TEST_PID_FILE: pidFile,
          TEST_AUTH_FILE: authFile,
          TEST_LOG_FILE: logFile,
          TEST_BINARY: binary,
          TEST_CONFIG: JSON.stringify(
            transport === "OpenSSH" ? { ...configuration, ssh: sshFixture } : configuration,
          ),
          TEST_DIRECTORY: directory,
          SYNARA_MOBILE_SSH_PATH: binary,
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
      assert.equal(
        readFileSync(authFile, "utf8"),
        transport === "Chisel" ? configuration.auth : "",
      );
      await until(() => existsSync(logFile));
      assert.match(readFileSync(logFile, "utf8"), /VPS tunnel: client: Connection error: refused/);
      companion.kill("SIGKILL");
      await until(() => !alive(tunnelPid));
    },
  );
