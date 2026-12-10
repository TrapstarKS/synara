import test from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  parseLoadedJob,
  listenerPids,
  verifyServiceOwnership,
  resolveServiceSettings,
  LINUX_HOST_FLAVORS,
  assertServiceAccount,
  isOwnedSystemdUnit,
  linuxHostLayout,
  parsePasswdEntry,
  parseSystemctlShow,
  planLinuxInstall,
  readUnitEnvironment,
  renderSystemdUnits,
  systemdUnitMarker,
} from "./service-config.mjs";
import { linuxService } from "./linux-service.mjs";
import { createPrivateFixtureDirectory } from "./test-private-directory.mjs";
import {
  synaraDesktopIdentity,
  synaraMobileCompanionLocation,
} from "../../../packages/shared/src/desktopIdentity.ts";

const job = {
  label: "com.synara.mobile.backend",
  port: 58090,
  file: "/repo with spaces/apps/server/dist/index.mjs",
};
const path = "/Users/test/Library/LaunchAgents/com.synara.mobile.backend.plist";
const backend = () => ({
  Label: job.label,
  WorkingDirectory: "/repo with spaces",
  ProgramArguments: [
    "/usr/bin/env",
    "-u",
    "SYNARA_AUTH_TOKEN",
    "-u",
    "VITE_DEV_SERVER_URL",
    "/runtime/bin/node",
    job.file,
    "--home-dir",
    "/data/custom synara",
    "--host",
    "127.0.0.1",
    "--port",
    "58090",
    "--no-browser",
  ],
  EnvironmentVariables: {
    SYNARA_MOBILE_HOME: "/data/custom mobile",
    SYNARA_MOBILE_ORIGIN: "https://test.ts.net:8443",
    PATH: "/runtime/bin:/usr/bin",
  },
});
const loaded = (installed = backend()) => ({
  path,
  program: installed.ProgramArguments[0],
  args: installed.ProgramArguments,
  pid: 1234,
  cwd: installed.WorkingDirectory,
  environment: { ...installed.EnvironmentVariables, XPC_SERVICE_NAME: job.label },
});
const settings = (extra = {}) =>
  resolveServiceSettings({
    backend: backend(),
    companion: { EnvironmentVariables: backend().EnvironmentVariables },
    defaultMobileHome: "/default/mobile",
    ...extra,
  });

test("reinstall preserves the mobile home and origin unless explicitly overridden", () => {
  assert.deepEqual(settings(), {
    mobileHome: resolve("/data/custom mobile"),
    origin: "https://test.ts.net:8443",
  });
  assert.deepEqual(
    settings({
      origin: "https://new.ts.net:8443",
      mobileHome: "/new/mobile",
    }),
    { mobileHome: resolve("/new/mobile"), origin: "https://new.ts.net:8443" },
  );
});

test("new install requires origin and inconsistent persisted settings fail closed", () => {
  assert.throws(() => settings({ backend: null, companion: null }), /origin is required/);
  assert.deepEqual(settings({ backend: null, companion: null, origin: "https://new.ts.net" }), {
    mobileHome: resolve("/default/mobile"),
    origin: "https://new.ts.net",
  });
  assert.throws(
    () => settings({ companion: { EnvironmentVariables: { SYNARA_MOBILE_HOME: "/other" } } }),
    /disagree/,
  );
  assert.equal(
    settings({
      companion: { EnvironmentVariables: { SYNARA_MOBILE_HOME: "/other" } },
      mobileHome: "/explicit",
    }).mobileHome,
    resolve("/explicit"),
  );
  for (const origin of [
    "http://test.ts.net",
    "https://test.ts.net/path",
    "https://user:pass@test.ts.net",
    "https://test.ts.net/#x",
  ])
    assert.throws(() => settings({ origin }));
});

test("launchctl parser extracts exact argument boundaries, environment and exec-preserved PID", () => {
  const installed = backend();
  const output = `gui/501/${job.label} = {\n\tpath = ${path}\n\tprogram = /usr/bin/env\n\targuments = {\n${installed.ProgramArguments.map((arg) => "\t\t" + arg).join("\n")}\n\t}\n\tworking directory = /repo with spaces\n\tenvironment = {\n${Object.entries(
    installed.EnvironmentVariables,
  )
    .map(([key, value]) => "\t\t" + key + " => " + value)
    .join("\n")}\n\t}\n\tpid = 1234\n}\n`;
  const parsed = parseLoadedJob(output);
  assert.deepEqual(parsed.args, installed.ProgramArguments);
  assert.equal(parsed.pid, 1234);
  verifyServiceOwnership({ job, path, installed, loaded: parsed, pids: [1234] });
  assert.throws(() => parseLoadedJob("unexpected launchctl format"), /Cannot verify/);
});

test("loaded job must match owned plist, exact program and actual listener PID", () => {
  const installed = backend(),
    running = loaded(installed);
  verifyServiceOwnership({ job, path, installed, loaded: running, pids: [1234] });
  verifyServiceOwnership({ job, path, installed, loaded: { ...running, pid: null }, pids: [] });
  for (const patch of [
    { pids: [4321] },
    { pids: [1234, 4321] },
    { installed: null },
    { loaded: { ...running, path: "/other.plist" } },
    { loaded: { ...running, program: "/unowned" } },
    { loaded: { ...running, args: ["/runtime/bin/node", "/other/repo/server.mjs"] } },
    {
      loaded: {
        ...running,
        environment: { ...running.environment, SYNARA_MOBILE_HOME: "/changed" },
      },
    },
    { loaded: null, pids: [1234] },
  ]) {
    assert.throws(() =>
      verifyServiceOwnership({ job, path, installed, loaded: running, pids: [1234], ...patch }),
    );
  }
});

test("substring paths and executable overrides cannot impersonate an owned service", () => {
  for (const installed of [
    { ...backend(), Program: "/bin/sh" },
    { ...backend(), Label: "another.label" },
    { ...backend(), ProgramArguments: ["/runtime/bin/node", "-e", job.file] },
    { ...backend(), ProgramArguments: ["/bin/sh", "-c", `echo ${job.file}`] },
    {
      ...backend(),
      ProgramArguments: backend().ProgramArguments.map((arg) =>
        arg === job.file ? job.file + ".other" : arg,
      ),
    },
  ])
    assert.throws(() => verifyServiceOwnership({ job, path, installed, loaded: null }));
});

test("listener inspection rejects errors or ambiguous output instead of assuming free ports", () => {
  assert.deepEqual(listenerPids({ status: 1, stdout: "", stderr: "" }), []);
  assert.deepEqual(listenerPids({ status: 0, stdout: "1234\n1234\n", stderr: "" }), [1234]);
  for (const result of [
    { status: 2, stdout: "" },
    { status: 0, stdout: "bad" },
    { status: 1, stdout: "123" },
    { status: 0, stdout: "", stderr: "inspection warning" },
    { error: new Error("no lsof"), status: null },
  ])
    assert.throws(() => listenerPids(result));
});

// --- Linux host (systemd) --------------------------------------------------

const hostAccount = { name: "synara-host", uid: 991, gid: 991, home: "/var/lib/synara-host" };
const hostEntries = {
  nodePath: "/var/lib/synara-host/.synara-host/production/node/bin/node",
  serverEntry: "/var/lib/synara-host/.synara-host/production/synara/dist/index.mjs",
  companionEntry: "/var/lib/synara-host/.synara-host/production/mobile-remote/server.mjs",
};
const renderHost = (extra = {}) =>
  renderSystemdUnits({
    layout: linuxHostLayout({ flavor: extra.flavor ?? "production", account: hostAccount }),
    account: hostAccount,
    ...hostEntries,
    ...extra,
  });

test("Linux flavors keep the desktop's companion home and port", () => {
  for (const [flavor, spec] of Object.entries(LINUX_HOST_FLAVORS)) {
    assert.equal(spec.homeName, synaraDesktopIdentity(flavor).defaultHomeDirectoryName, flavor);
    assert.equal(spec.companionPort, synaraMobileCompanionLocation({ flavor }).port, flavor);
  }
  const stable = linuxHostLayout({ account: hostAccount });
  assert.equal(stable.mobileHome, "/var/lib/synara-host/.synara-mobile");
  assert.equal(stable.units.server.name, "synara-host-server.service");
  assert.equal(stable.units.companion.name, "synara-host-companion.service");
  const remote = linuxHostLayout({ flavor: "remote", account: hostAccount });
  assert.equal(remote.dataHome, "/var/lib/synara-host/.synara-remote");
  assert.equal(remote.mobileHome, "/var/lib/synara-host/.synara-remote/mobile");
  assert.equal(remote.units.server.name, "synara-host-remote-server.service");
  assert.throws(() => linuxHostLayout({ flavor: "beta", account: hostAccount }), /Unknown flavor/);
  const ports = Object.keys(LINUX_HOST_FLAVORS).flatMap((flavor) => {
    const layout = linuxHostLayout({ flavor, account: hostAccount });
    return [layout.serverPort, layout.companionPort];
  });
  assert.equal(new Set(ports).size, ports.length);
  assert.throws(() => linuxHostLayout({ flavor: "toString", account: hostAccount }), /flavor/);
});

test("generated units run hardened, unprivileged and on loopback", () => {
  const { server, companion } = renderHost({ origin: "https://host.example.ts.net:8443/" });
  for (const [unit, name] of [
    [server, "synara-host-server.service"],
    [companion, "synara-host-companion.service"],
  ]) {
    assert.ok(isOwnedSystemdUnit(unit, name));
    for (const line of [
      "User=synara-host",
      "Group=991",
      "NoNewPrivileges=yes",
      "ProtectSystem=strict",
      "ProtectHome=tmpfs",
      "BindPaths=/var/lib/synara-host",
      "ReadWritePaths=/var/lib/synara-host",
      "PrivateTmp=yes",
      "UMask=0077",
      "Restart=on-failure",
      "WantedBy=multi-user.target",
    ])
      assert.ok(unit.split("\n").includes(line), `${name}: ${line}`);
    assert.doesNotMatch(unit, /User=root|AmbientCapabilities|token|secret/i);
  }
  assert.match(
    server,
    /^ExecStart=\/var\/lib\/synara-host\/\.synara-host\/production\/node\/bin\/node \/var\/lib\/synara-host\/\.synara-host\/production\/synara\/dist\/index\.mjs --mode web --home-dir \/var\/lib\/synara-host\/\.synara --host 127\.0\.0\.1 --port 58191 --no-browser$/m,
  );
  assert.doesNotMatch(server, /public-url/);
  assert.match(server, /^Environment=SYNARA_HOST_COMPANION=1$/m);
  assert.deepEqual(readUnitEnvironment(companion), {
    HOME: "/var/lib/synara-host",
    PATH: "/var/lib/synara-host/.synara-host/production/node/bin:/var/lib/synara-host/.local/bin:/usr/local/bin:/usr/bin:/bin",
    SYNARA_MOBILE_HOME: "/var/lib/synara-host/.synara-mobile",
    SYNARA_MOBILE_PORT: "58091",
    SYNARA_MOBILE_DESKTOP_HOME: "/var/lib/synara-host/.synara",
    SYNARA_MOBILE_ORIGIN: "https://host.example.ts.net:8443",
  });
  assert.match(companion, /^Wants=network-online\.target synara-host-server\.service$/m);
  assert.doesNotMatch(renderHost().companion, /SYNARA_MOBILE_ORIGIN/);
  assert.throws(() => renderHost({ origin: "http://host.example:8443" }), /HTTPS/);
});

test("refuses root, hub accounts and paths systemd would reinterpret", () => {
  for (const account of [
    { ...hostAccount, name: "root", uid: 0, gid: 0, home: "/root" },
    { ...hostAccount, uid: 0 },
    { ...hostAccount, gid: 0 },
    { ...hostAccount, name: "synara-hub" },
    { ...hostAccount, name: "synara-tunnel" },
    { ...hostAccount, home: "/" },
    { ...hostAccount, home: "/home" },
  ])
    assert.throws(() => assertServiceAccount(account), /Refusing|home|path/, account.name);
  assert.throws(
    () =>
      renderSystemdUnits({
        ...hostEntries,
        layout: linuxHostLayout({ account: hostAccount }),
        account: { ...hostAccount, uid: 0 },
      }),
    /Refusing/,
  );
  for (const nodePath of [
    "/opt/my node/node",
    "/opt/%h/node",
    "relative/node",
    "/opt/../node",
    "/opt/a$b/node",
  ])
    assert.throws(() => renderHost({ nodePath }), /plain absolute path/, nodePath);
  assert.deepEqual(
    parsePasswdEntry(
      "synara-host:x:991:991::/var/lib/synara-host:/usr/sbin/nologin\n",
      "synara-host",
    ),
    hostAccount,
  );
  assert.throws(() => parsePasswdEntry("", "synara-host"), /not found/);
});

test("install plan never restarts a running unit", () => {
  const { server } = renderHost();
  const unit = {
    name: "synara-host-server.service",
    path: "/etc/systemd/system/synara-host-server.service",
  };
  const active = { LoadState: "loaded", ActiveState: "active", FragmentPath: unit.path };
  const changed = server.replace("RestartSec=5", "RestartSec=9");
  assert.deepEqual(
    planLinuxInstall([{ ...unit, desired: server, existing: changed, show: active }]),
    [{ ...unit, write: true, start: false, pendingRestart: true }],
  );
  assert.deepEqual(
    planLinuxInstall([{ ...unit, desired: server, existing: server, show: active }]),
    [{ ...unit, write: false, start: false, pendingRestart: false }],
  );
  for (const ActiveState of ["activating", "reloading", "deactivating"])
    assert.equal(
      planLinuxInstall([
        { ...unit, desired: server, existing: server, show: { ...active, ActiveState } },
      ])[0].start,
      false,
    );
  for (const ActiveState of ["inactive", "failed"])
    assert.deepEqual(
      planLinuxInstall([
        { ...unit, desired: server, existing: server, show: { ...active, ActiveState } },
      ]),
      [{ ...unit, write: false, start: true, pendingRestart: false }],
    );
  assert.deepEqual(
    planLinuxInstall([
      {
        ...unit,
        desired: server,
        existing: null,
        show: { LoadState: "not-found", ActiveState: "inactive" },
      },
    ]),
    [{ ...unit, write: true, start: true, pendingRestart: false }],
  );
  assert.throws(
    () => planLinuxInstall([{ ...unit, desired: server, existing: "[Unit]\n", show: active }]),
    /not managed/,
  );
  assert.throws(
    () =>
      planLinuxInstall([
        {
          ...unit,
          desired: server,
          existing: null,
          show: { ...active, FragmentPath: "/lib/systemd/system/x.service" },
        },
      ]),
    /outside its managed path/,
  );
  assert.throws(
    () =>
      planLinuxInstall([
        { ...unit, desired: server, existing: server, show: { ...active, LoadState: "masked" } },
      ]),
    /masked/,
  );
  assert.equal(systemdUnitMarker("a.service").includes("a.service"), true);
  assert.deepEqual(parseSystemctlShow("LoadState=loaded\nActiveState=active\nFragmentPath=\n"), {
    LoadState: "loaded",
    ActiveState: "active",
    FragmentPath: "",
  });
});

function fakeHost() {
  const root = createPrivateFixtureDirectory("synara-host-service-");
  const home = join(root, "home");
  const units = join(root, "units");
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(units, { mode: 0o755 });
  const bundle = join(home, "bundle");
  mkdirSync(bundle, { mode: 0o755 });
  const entries = {
    nodePath: join(bundle, "node"),
    serverEntry: join(bundle, "index.mjs"),
    companionEntry: join(bundle, "server.mjs"),
  };
  for (const file of Object.values(entries)) writeFileSync(file, "", { mode: 0o755 });
  const active = new Set();
  const calls = [];
  const log = [];
  const run = (command, args) => {
    if (command === "getent")
      return {
        status: 0,
        stdout: `synara-host:x:${process.getuid()}:${process.getgid()}::${home}:/usr/sbin/nologin\n`,
      };
    calls.push(args.join(" "));
    const [verb, ...rest] = args;
    const name = rest.at(-1);
    if (verb === "show") {
      const path = join(units, rest[0]);
      const loaded = existsSync(path);
      return {
        status: 0,
        stdout: `LoadState=${loaded ? "loaded" : "not-found"}\nActiveState=${active.has(rest[0]) ? "active" : "inactive"}\nSubState=running\nMainPID=0\nFragmentPath=${loaded ? path : ""}\n`,
      };
    }
    if (verb === "start") active.add(name);
    if (verb === "disable") active.delete(name);
    return { status: 0, stdout: "" };
  };
  const service = (command, extra = {}) =>
    linuxService({
      command,
      ...entries,
      ...extra,
      deps: {
        run,
        getuid: () => 0,
        portInUse: async () => false,
        log: (line) => log.push(line),
        unitDirectory: units,
        ...extra.deps,
      },
    });
  return { root, home, units, active, calls, log, service };
}

const rootPasswd = (command) =>
  command === "getent"
    ? { status: 0, stdout: "root:x:0:0:root:/root:/bin/bash\n" }
    : { status: 0, stdout: "" };
const missingPasswd = (command) =>
  command === "getent" ? { status: 2, stdout: "" } : { status: 0, stdout: "" };
const linuxOnlyFs = { skip: process.platform === "win32" && "POSIX ownership fixture" };

test(
  "install writes and starts both units, then leaves running units alone",
  linuxOnlyFs,
  async () => {
    const host = fakeHost();
    try {
      await host.service("install", { origin: "https://host.example.ts.net" });
      const serverPath = join(host.units, "synara-host-server.service");
      const companionPath = join(host.units, "synara-host-companion.service");
      assert.ok(isOwnedSystemdUnit(readFileSync(serverPath, "utf8"), "synara-host-server.service"));
      assert.equal(statSync(join(host.home, ".synara")).mode & 0o777, 0o700);
      assert.equal(statSync(join(host.home, ".synara-mobile")).mode & 0o777, 0o700);
      assert.deepEqual(
        host.calls.filter((call) => !call.startsWith("show")),
        [
          "daemon-reload",
          "enable synara-host-server.service",
          "start synara-host-server.service",
          "enable synara-host-companion.service",
          "start synara-host-companion.service",
        ],
      );
      host.calls.length = 0;
      // Reinstall without --origin while running: the origin is kept and nothing restarts.
      await host.service("install");
      assert.equal(
        readUnitEnvironment(readFileSync(companionPath, "utf8")).SYNARA_MOBILE_ORIGIN,
        "https://host.example.ts.net",
      );
      assert.ok(
        host.calls.every(
          (call) => !/^(start|restart|stop|try-restart|reload-or-restart)\b/.test(call),
        ),
      );
      assert.ok(!host.calls.includes("daemon-reload"));
      host.calls.length = 0;
      // A changed unit on a running service is written but not restarted.
      await host.service("install", { origin: "https://other.example.ts.net" });
      assert.ok(host.calls.includes("daemon-reload"));
      assert.ok(host.calls.every((call) => !/^(start|restart|stop|try-restart)\b/.test(call)));
      assert.ok(
        host.log.some((line) => /synara-host-companion\.service.*not restarted/.test(line)),
      );
      host.calls.length = 0;
      await host.service("uninstall");
      assert.deepEqual(
        host.calls.filter((call) => !call.startsWith("show")),
        [
          "disable --now synara-host-companion.service",
          "disable --now synara-host-server.service",
          "daemon-reload",
        ],
      );
      assert.ok(!existsSync(serverPath) && !existsSync(companionPath));
      assert.ok(existsSync(join(host.home, ".synara-mobile")), "data is preserved");
    } finally {
      rmSync(host.root, { recursive: true, force: true });
    }
  },
);

test("install refuses a non-root caller, foreign units and busy ports", linuxOnlyFs, async () => {
  const host = fakeHost();
  try {
    await assert.rejects(host.service("install", { deps: { getuid: () => 1000 } }), /sudo/);
    await assert.rejects(
      host.service("install", { deps: { portInUse: async () => true } }),
      /listener/,
    );
    assert.ok(!existsSync(join(host.units, "synara-host-server.service")));
    writeFileSync(join(host.units, "synara-host-companion.service"), "[Unit]\nDescription=mine\n");
    await assert.rejects(host.service("install"), /not managed/);
    await assert.rejects(host.service("uninstall"), /not managed/);
    assert.equal(
      readFileSync(join(host.units, "synara-host-companion.service"), "utf8"),
      "[Unit]\nDescription=mine\n",
    );
    assert.ok(host.calls.every((call) => call.startsWith("show")));
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
});

test("install refuses the root account and writable executables", linuxOnlyFs, async () => {
  const host = fakeHost();
  try {
    await assert.rejects(
      host.service("install", { user: "root", deps: { run: rootPasswd } }),
      /Refusing/,
    );
    await assert.rejects(host.service("install", { deps: { run: missingPasswd } }), /useradd/);
    const writable = join(host.home, "bundle", "server.mjs");
    chmodSync(writable, 0o777);
    await assert.rejects(host.service("install"), /not group\/other writable/);
    assert.deepEqual(
      host.calls.filter((call) => !call.startsWith("show")),
      [],
    );
  } finally {
    rmSync(host.root, { recursive: true, force: true });
  }
});
