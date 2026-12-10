import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createHmac } from "node:crypto";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import {
  createUpstreamResolver,
  discoverDesktopUpstream,
  discoverProcessUpstream,
  parseDesktopEnvironment,
  parseProcessTable,
} from "./desktop-upstream.mjs";

const executable = "/Applications/Synara.app/Contents/MacOS/Synara";
const home = "/Users/test/.synara";
const token = "a".repeat(48);
const table = `
  40     1 ${executable}
  41    40 ${executable} --max-old-space-size=6144 /Applications/Synara.app/Contents/Resources/app.asar/apps/server/dist/index.mjs
  42     1 ${executable} --max-old-space-size=6144 /tmp/apps/server/dist/index.mjs
`;

test("desktop discovery accepts only the server child owned by the installed app", () => {
  assert.deepEqual(
    parseProcessTable(table, executable).map((row) => row.pid),
    [41],
  );
  const environment = `${executable} server SYNARA_MODE=desktop SYNARA_PORT=56673 SYNARA_HOME=${home} SYNARA_AUTH_TOKEN=${token} PATH=/usr/bin`;
  assert.deepEqual(parseDesktopEnvironment(environment, home), { port: 56673, token });
  for (const changed of [
    environment.replace("SYNARA_MODE=desktop", "SYNARA_MODE=server"),
    environment.replace("SYNARA_PORT=56673", "SYNARA_PORT=80"),
    environment.replace(home, "/Users/test/other"),
    environment.replace(token, "short"),
  ])
    assert.equal(parseDesktopEnvironment(changed, home), null);
});

test("desktop discovery verifies that the candidate owns its advertised listener", async () => {
  const calls = [];
  const exec = (command, args) => {
    calls.push([command, args]);
    if (command === "/bin/ps" && args.includes("-axo")) return table;
    if (command === "/bin/ps")
      return `${executable} server SYNARA_MODE=desktop SYNARA_PORT=56673 SYNARA_HOME=${home} SYNARA_AUTH_TOKEN=${token}`;
    if (command === "/usr/sbin/lsof") return "41\n";
    throw new Error("unexpected command");
  };
  assert.deepEqual(
    await discoverProcessUpstream({
      desktopExecutable: executable,
      desktopHome: home,
      exec,
    }),
    {
      origin: "http://127.0.0.1:56673",
      token,
      scope: `desktop:${resolve(home)}`,
    },
  );
  assert.equal(
    calls.some(([command]) => command === "/usr/sbin/lsof"),
    true,
  );
  await assert.rejects(
    () =>
      discoverProcessUpstream({
        desktopExecutable: executable,
        desktopHome: home,
        exec: (command, args) =>
          command === "/bin/ps" && args.includes("-axo")
            ? table
            : command === "/bin/ps"
              ? `${executable} SYNARA_MODE=desktop SYNARA_PORT=56673 SYNARA_HOME=${home} SYNARA_AUTH_TOKEN=${token}`
              : Promise.resolve("99\n"),
      }),
    /not running/,
  );
});

test("resolver caches discovery briefly, invalidates on failure and preserves fixed test targets", () => {
  let discoveries = 0,
    clock = 1;
  const resolver = createUpstreamResolver({
    discover: () => ({
      origin: `http://127.0.0.1:${5000 + ++discoveries}`,
      token,
      scope: home,
    }),
    cacheMs: 10,
    now: () => clock,
  });
  assert.equal(resolver.resolve().origin, "http://127.0.0.1:5001");
  assert.equal(resolver.resolve().origin, "http://127.0.0.1:5001");
  resolver.invalidate();
  assert.equal(resolver.resolve().origin, "http://127.0.0.1:5002");
  clock += 11;
  assert.equal(resolver.resolve().origin, "http://127.0.0.1:5003");

  const fixed = createUpstreamResolver({ upstream: "http://127.0.0.1:7777", token });
  assert.deepEqual(fixed.resolve(), {
    origin: "http://127.0.0.1:7777",
    token,
    scope: "http://127.0.0.1:7777",
  });
  assert.throws(() => createUpstreamResolver({ upstream: "https://example.com" }));
});

test("resolver shares pending discovery even after its cache TTL elapsed", async () => {
  const pending = Promise.withResolvers();
  const target = { origin: "http://127.0.0.1:5001", token };
  let calls = 0;
  let clock = 0;
  const resolver = createUpstreamResolver({
    discover: () => {
      calls++;
      return pending.promise;
    },
    cacheMs: 10,
    now: () => clock,
  });
  const first = resolver.resolve();
  clock = 20;
  assert.equal(resolver.resolve(), first);
  assert.equal(calls, 1);
  pending.resolve(target);
  assert.equal(await first, target);
  clock = 21;
  assert.equal(await resolver.resolve(), target);
  assert.equal(calls, 1, "the cache TTL starts after discovery completes");
});

test("an older failed discovery cannot invalidate a newer successful result", async () => {
  const old = Promise.withResolvers();
  const current = { origin: "http://127.0.0.1:5002", token: "b".repeat(48) };
  let calls = 0;
  const resolver = createUpstreamResolver({
    discover: () => (++calls === 1 ? old.promise : Promise.resolve(current)),
  });
  const first = resolver.resolve();
  resolver.invalidate();
  assert.equal(await resolver.resolve(), current);
  const rejected = assert.rejects(first, /old endpoint unavailable/);
  old.reject(new Error("old endpoint unavailable"));
  await rejected;
  assert.equal(await resolver.resolve(), current);
  assert.equal(calls, 2, "a stale rejection must not expire the current cache");
});

test("resolver keeps a failed discovery briefly so request bursts do not rerun it", async () => {
  const target = { origin: "http://127.0.0.1:5001", token };
  let calls = 0;
  let clock = 0;
  const resolver = createUpstreamResolver({
    discover: async () => {
      if (++calls === 1) throw new Error("Synara.app is not running");
      return target;
    },
    failureCacheMs: 10,
    now: () => clock,
  });
  await assert.rejects(resolver.resolve(), /not running/);
  resolver.invalidate();
  await assert.rejects(resolver.resolve(), /not running/);
  assert.equal(calls, 1, "invalidate() keeps the negative entry");
  clock = 11;
  assert.equal(await resolver.resolve(), target);
  assert.equal(calls, 2);

  calls = 0;
  clock = 20;
  resolver.invalidate();
  await assert.rejects(resolver.resolve(), /not running/);
  assert.equal(await resolver.resolve({ fresh: true }), target);
  assert.equal(calls, 2, "fresh discovery bypasses the negative entry");
});

test("invalidation detaches older work without replacing a new pending discovery", async () => {
  const old = Promise.withResolvers();
  const next = Promise.withResolvers();
  const previous = { origin: "http://127.0.0.1:5001", token };
  const current = { origin: "http://127.0.0.1:5002", token: "b".repeat(48) };
  let clock = 0;
  let calls = 0;
  const resolver = createUpstreamResolver({
    discover: () => (++calls === 1 ? old.promise : next.promise),
    cacheMs: 10,
    now: () => clock,
  });
  const first = resolver.resolve();
  const second = resolver.resolve({ fresh: true });
  assert.notEqual(first, second);
  old.resolve(previous);
  assert.equal(await first, previous);
  clock = 20;
  assert.equal(resolver.resolve(), second);
  next.resolve(current);
  assert.equal(await second, current);
  assert.equal(await resolver.resolve(), current);
  assert.equal(calls, 2);
});

test("legacy discovery uses the explicit app executable without crossing into Stable", async (t) => {
  const previous = process.env.SYNARA_MOBILE_DESKTOP_EXECUTABLE;
  t.after(() => {
    if (previous === undefined) delete process.env.SYNARA_MOBILE_DESKTOP_EXECUTABLE;
    else process.env.SYNARA_MOBILE_DESKTOP_EXECUTABLE = previous;
  });
  const beta = "/Applications/Synara Beta.app/Contents/MacOS/Synara Beta";
  const betaHome = createPrivateFixtureDirectory("synara-mobile-beta-");
  t.after(() => rmSync(betaHome, { recursive: true, force: true }));
  process.env.SYNARA_MOBILE_DESKTOP_EXECUTABLE = beta;
  const result = await discoverDesktopUpstream({
    desktopHome: betaHome,
    platform: "darwin",
    legacyProcessDiscovery: true,
    log: () => {},
    exec: (command, args) => {
      if (args.includes("-axo"))
        return (
          table +
          `\n 50 1 ${beta}\n 51 50 ${beta} /Applications/Synara Beta.app/Contents/Resources/app.asar/apps/server/dist/index.mjs`
        );
      if (command === "/bin/ps") {
        assert.equal(args[2], "51");
        return `${beta} SYNARA_MODE=desktop SYNARA_PORT=58010 SYNARA_HOME=${betaHome} SYNARA_AUTH_TOKEN=${token}`;
      }
      return "51\n";
    },
  });
  assert.equal(result.origin, "http://127.0.0.1:58010");
  assert.equal(result.scope, `desktop:${resolve(betaHome)}`);
});

test("macOS discovery reads the private runtime file and never inspects processes", async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-darwin-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const exec = () => assert.fail("macOS discovery must not run ps or lsof");
  const options = { desktopHome: directory, platform: "darwin", exec, log: () => {} };
  await assert.rejects(discoverDesktopUpstream(options), /updated Synara desktop/);

  mkdirSync(join(directory, "userdata"), { mode: 0o700 });
  const secret = "s".repeat(48);
  writeFileSync(
    join(directory, "userdata", "server-runtime.json"),
    JSON.stringify({
      version: 1,
      pid: process.pid,
      port: 4567,
      origin: "http://127.0.0.1:4567",
      desktopAuthToken: token,
      externalMcpRuntimeSecret: secret,
    }),
    { mode: 0o600 },
  );
  const fetchImpl = async (_url, init) => ({
    ok: true,
    json: async () => ({
      proof: createHmac("sha256", secret)
        .update("synara.external-mcp.runtime\0")
        .update(init.headers["x-synara-runtime-challenge"])
        .digest("base64url"),
    }),
  });
  assert.deepEqual(await discoverDesktopUpstream({ ...options, fetchImpl }), {
    origin: "http://127.0.0.1:4567",
    token,
    scope: `desktop:${resolve(directory)}`,
  });
});

test(
  "Linux discovery follows a headless host companion through its private runtime file",
  { skip: process.platform === "win32" && "POSIX ownership and mode checks" },
  async (t) => {
    // BOTN-D01: `synara --host-companion` (web mode, loopback, no public URL) writes
    // this file 0600 under its home; the companion on the VPS runs as the same user.
    const directory = createPrivateFixtureDirectory("synara-mobile-linux-");
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const exec = () => assert.fail("Linux discovery must not run ps or lsof");
    const options = {
      desktopHome: directory,
      platform: "linux",
      exec,
      legacyProcessDiscovery: true,
      log: () => assert.fail("Linux discovery has no legacy process fallback"),
    };
    await assert.rejects(discoverDesktopUpstream(options), /updated Synara desktop/);

    mkdirSync(join(directory, "userdata"), { mode: 0o700 });
    const runtimePath = join(directory, "userdata", "server-runtime.json");
    const secret = "h".repeat(48);
    const hostToken = "0123456789abcdef".repeat(3);
    writeFileSync(
      runtimePath,
      `${JSON.stringify({
        version: 1,
        pid: process.pid,
        host: "127.0.0.1",
        port: 3773,
        origin: "http://127.0.0.1:3773",
        startedAt: new Date(0).toISOString(),
        externalMcpRuntimeSecret: secret,
        desktopAuthToken: hostToken,
      })}\n`,
      { mode: 0o600 },
    );
    const challenges = [];
    const fetchImpl = async (url, init) => {
      challenges.push(String(url));
      return {
        ok: true,
        json: async () => ({
          proof: createHmac("sha256", secret)
            .update("synara.external-mcp.runtime\0")
            .update(init.headers["x-synara-runtime-challenge"])
            .digest("base64url"),
        }),
      };
    };
    assert.deepEqual(await discoverDesktopUpstream({ ...options, fetchImpl }), {
      origin: "http://127.0.0.1:3773",
      token: hostToken,
      scope: `desktop:${resolve(directory)}`,
    });
    assert.deepEqual(challenges, ["http://127.0.0.1:3773/api/mcp/external/runtime-challenge"]);

    // A runtime file readable by the group (another account on the VPS) is refused.
    chmodSync(runtimePath, 0o640);
    await assert.rejects(
      discoverDesktopUpstream({ ...options, fetchImpl }),
      /private to the current user/,
    );
    chmodSync(runtimePath, 0o600);
    chmodSync(join(directory, "userdata"), 0o750);
    await assert.rejects(
      discoverDesktopUpstream({ ...options, fetchImpl }),
      /private to the current user/,
    );
    chmodSync(join(directory, "userdata"), 0o700);

    // A wrong instance answering on the advertised port never gets the credential.
    await assert.rejects(
      discoverDesktopUpstream({
        ...options,
        fetchImpl: async () => ({ ok: true, json: async () => ({ proof: "x".repeat(43) }) }),
      }),
      /Cannot verify the running Synara instance/,
    );
  },
);

test("legacy process discovery runs only behind its compatibility flag and is logged", async (t) => {
  const directory = createPrivateFixtureDirectory("synara-mobile-legacy-");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const logs = [];
  const exec = (command, args) => {
    if (args.includes("-axo")) return table;
    if (command === "/bin/ps")
      return `${executable} SYNARA_MODE=desktop SYNARA_PORT=56673 SYNARA_HOME=${directory} SYNARA_AUTH_TOKEN=${token}`;
    return "41\n";
  };
  const options = {
    desktopExecutable: executable,
    desktopHome: directory,
    platform: "darwin",
    exec,
    log: (line) => logs.push(line),
  };
  await assert.rejects(discoverDesktopUpstream(options), /updated Synara desktop/);
  assert.deepEqual(logs, []);
  const result = await discoverDesktopUpstream({ ...options, legacyProcessDiscovery: true });
  assert.equal(result.token, token);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /SYNARA_MOBILE_LEGACY_PS_DISCOVERY/);
  assert.ok(!logs[0].includes(token));
});
