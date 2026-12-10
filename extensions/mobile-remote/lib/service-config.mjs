import { basename, isAbsolute, resolve } from "node:path";

export function parseLoadedJob(output) {
  const field = (name) => output.match(new RegExp(`^\\t${name} = (.+)$`, "m"))?.[1];
  const block = output.match(/^\targuments = \{\n([\s\S]*?)^\t\}/m)?.[1];
  if (!block || !field("program") || !field("path"))
    throw new Error("Cannot verify loaded launchd job");
  const args = block
    .trimEnd()
    .split("\n")
    .map((line) => {
      if (!line.startsWith("\t\t")) throw new Error("Cannot parse launchd arguments");
      return line.slice(2);
    });
  const environment = {};
  const envBlock = output.match(/^\tenvironment = \{\n([\s\S]*?)^\t\}/m)?.[1] ?? "";
  for (const line of envBlock.trimEnd().split("\n")) {
    const match = line.match(/^\t\t([^ ]+) => (.*)$/);
    if (match) environment[match[1]] = match[2];
  }
  const pid = field("pid");
  if (pid !== undefined && !/^[1-9]\d*$/.test(pid)) throw new Error("Cannot verify launchd PID");
  return {
    path: field("path"),
    program: field("program"),
    args,
    pid: pid ? Number(pid) : null,
    cwd: field("working directory"),
    environment,
  };
}

export function listenerPids(result) {
  if (result.error || ![0, 1].includes(result.status) || (result.stderr ?? "").trim())
    throw new Error("Cannot inspect listening processes");
  const lines = (result.stdout ?? "").trim().split("\n").filter(Boolean);
  if (result.status === 1 && lines.length) throw new Error("Ambiguous listener inspection");
  if (lines.some((line) => !/^[1-9]\d*$/.test(line))) throw new Error("Invalid listener PID");
  return [...new Set(lines.map(Number))];
}

function ownedArguments(job, args) {
  if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string" || /[\r\n]/.test(arg)))
    return false;
  let offset = 0;
  if (args[0] === "/usr/bin/env") {
    if (
      args[1] !== "-u" ||
      args[2] !== "SYNARA_AUTH_TOKEN" ||
      args[3] !== "-u" ||
      args[4] !== "VITE_DEV_SERVER_URL"
    )
      return false;
    offset = 5;
  }
  if (
    !isAbsolute(args[offset] ?? "") ||
    basename(args[offset]) !== "node" ||
    args[offset + 1] !== job.file
  )
    return false;
  const remaining = args.slice(offset + 2);
  if (job.port === 58091) return remaining.length === 0;
  return (
    remaining.length === 7 &&
    remaining[0] === "--home-dir" &&
    isAbsolute(remaining[1]) &&
    remaining[2] === "--host" &&
    remaining[3] === "127.0.0.1" &&
    remaining[4] === "--port" &&
    remaining[5] === String(job.port) &&
    remaining[6] === "--no-browser"
  );
}

export function verifyServiceOwnership({ job, path, installed, loaded, pids = [] }) {
  if (
    installed &&
    (installed.Label !== job.label ||
      !ownedArguments(job, installed.ProgramArguments) ||
      (installed.Program !== undefined && installed.Program !== installed.ProgramArguments[0]))
  ) {
    throw new Error(`Service configuration is not owned by this checkout: ${job.label}`);
  }
  if (loaded) {
    if (
      !installed ||
      loaded.path !== path ||
      !ownedArguments(job, loaded.args) ||
      loaded.program !== (installed.Program ?? installed.ProgramArguments[0]) ||
      JSON.stringify(loaded.args) !== JSON.stringify(installed.ProgramArguments) ||
      loaded.cwd !== installed.WorkingDirectory ||
      Object.entries(installed.EnvironmentVariables ?? {}).some(
        ([key, value]) => loaded.environment[key] !== value,
      )
    ) {
      throw new Error(`Cannot prove loaded service ownership/configuration: ${job.label}`);
    }
  }
  if (pids.some((pid) => !loaded?.pid || pid !== loaded.pid))
    throw new Error(`Port ${job.port} has a listener outside its owned service`);
}

export function resolveServiceSettings({
  backend,
  companion,
  origin,
  mobileHome,
  defaultMobileHome,
}) {
  const configs = [backend, companion].filter(Boolean);
  function choose(override, existing, fallback, label) {
    if (override !== undefined) return override;
    const values = [...new Set(existing.filter((value) => value !== undefined))];
    if (values.length > 1)
      throw new Error(`Existing ${label} settings disagree; provide an explicit override`);
    return values[0] ?? fallback;
  }
  const rawOrigin = choose(
    origin,
    configs.map((c) => c.EnvironmentVariables?.SYNARA_MOBILE_ORIGIN),
    undefined,
    "origin",
  );
  if (!rawOrigin) throw new Error("--origin is required for a new installation");
  return {
    origin: normalizeHttpsOrigin(rawOrigin),
    mobileHome: resolve(
      choose(
        mobileHome,
        configs.map((c) => c.EnvironmentVariables?.SYNARA_MOBILE_HOME),
        defaultMobileHome,
        "mobile home",
      ),
    ),
  };
}

// ---------------------------------------------------------------------------
// Linux host (systemd). The headless server and the companion run as a
// dedicated unprivileged account, one pair of units per installation flavor.
// ---------------------------------------------------------------------------

/**
 * Per-flavor layout of a Linux host. Data homes and companion ports mirror
 * `packages/shared/src/desktopIdentity.ts` (checked by service-config.test.mjs);
 * the loopback server ports are host-only and sit beside them.
 */
export const LINUX_HOST_FLAVORS = Object.freeze({
  production: { unitSuffix: "", label: "Stable", homeName: ".synara", companionPort: 58091 },
  beta: { unitSuffix: "-beta", label: "Beta", homeName: ".synara-beta", companionPort: 58092 },
  remote: {
    unitSuffix: "-remote",
    label: "Remote",
    homeName: ".synara-remote",
    companionPort: 58093,
  },
  canary: {
    unitSuffix: "-canary",
    label: "Canary",
    homeName: ".synara-canary",
    companionPort: 58094,
  },
  cua: { unitSuffix: "-cua", label: "CUA", homeName: ".synara-cua", companionPort: 58095 },
  development: {
    unitSuffix: "-dev",
    label: "Development",
    homeName: ".synara-dev",
    companionPort: 58096,
  },
});
export const LINUX_HOST_DEFAULT_USER = "synara-host";
// Accounts that belong to the VPS hub/relay and must never run host agents.
const RESERVED_SERVICE_ACCOUNTS = new Set(["root", "synara-hub", "synara-tunnel"]);
// systemd expands `%` specifiers and splits on whitespace; quoting rules differ
// between directives. Accept only plain absolute paths so no value needs quoting.
const SYSTEMD_SAFE_PATH = /^\/(?:[\w.@+-]+\/)*[\w.@+-]+$/;
const RUNNING_STATES = new Set(["active", "activating", "reloading", "deactivating", "refreshing"]);

export function assertSystemdPath(path, label) {
  if (
    typeof path !== "string" ||
    !SYSTEMD_SAFE_PATH.test(path) ||
    path.split("/").some((segment) => segment === "." || segment === "..")
  )
    throw new Error(`${label} must be a plain absolute path without spaces or special characters`);
  return path;
}

export function normalizeHttpsOrigin(rawOrigin) {
  const parsed = new URL(rawOrigin);
  if (
    parsed.protocol !== "https:" ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  )
    throw new Error("Expected HTTPS origin");
  return parsed.origin;
}

export function parsePasswdEntry(output, name) {
  const line = String(output ?? "")
    .split("\n")
    .find((entry) => entry.startsWith(`${name}:`));
  if (!line) throw new Error(`Service account not found: ${name}`);
  const fields = line.split(":");
  if (fields.length !== 7) throw new Error(`Cannot parse service account: ${name}`);
  const [, , uid, gid, , home] = fields;
  if (!/^\d+$/.test(uid) || !/^\d+$/.test(gid))
    throw new Error(`Cannot parse service account: ${name}`);
  return { name, uid: Number(uid), gid: Number(gid), home };
}

export function assertServiceAccount(account) {
  if (!/^[a-z_][a-z0-9_-]{0,31}$/.test(account.name ?? ""))
    throw new Error("Invalid service account name");
  if (RESERVED_SERVICE_ACCOUNTS.has(account.name) || account.uid === 0 || account.gid === 0)
    throw new Error(
      `Refusing to run Synara host services as ${account.name}; use a dedicated unprivileged account such as ${LINUX_HOST_DEFAULT_USER}`,
    );
  assertSystemdPath(account.home, "Service account home");
  if (account.home.split("/").length < 3)
    throw new Error("Service account home must be a dedicated directory");
  return account;
}

export function linuxHostLayout({ flavor = "production", account }) {
  const spec = LINUX_HOST_FLAVORS[flavor];
  if (!Object.hasOwn(LINUX_HOST_FLAVORS, flavor) || !spec)
    throw new Error(`Unknown flavor: ${flavor}`);
  const dataHome = `${account.home}/${spec.homeName}`;
  const unit = (role) => {
    const name = `synara-host${spec.unitSuffix}-${role}.service`;
    return { name, path: `/etc/systemd/system/${name}` };
  };
  return {
    flavor,
    label: spec.label,
    dataHome,
    // Stable keeps the legacy companion directory; other flavors nest it.
    mobileHome: flavor === "production" ? `${account.home}/.synara-mobile` : `${dataHome}/mobile`,
    companionPort: spec.companionPort,
    serverPort: spec.companionPort + 100,
    units: { server: unit("server"), companion: unit("companion") },
  };
}

export function systemdUnitMarker(unitName) {
  return `# Managed by Synara service.mjs: ${unitName}. Reinstalling overwrites manual edits.`;
}

export function isOwnedSystemdUnit(text, unitName) {
  return typeof text === "string" && text.split("\n", 1)[0] === systemdUnitMarker(unitName);
}

export function readUnitEnvironment(text) {
  const environment = {};
  for (const line of String(text ?? "").split("\n")) {
    const match = line.match(/^Environment=([A-Z0-9_]+)=(.*)$/);
    if (match) environment[match[1]] = match[2];
  }
  return environment;
}

/**
 * Hardening from mates-multidevice 3.8: never root, no privilege gain, the OS
 * read-only, other homes hidden, and writes limited to the service home.
 */
function hardening(account) {
  return [
    `User=${account.name}`,
    `Group=${account.gid}`,
    `WorkingDirectory=${account.home}`,
    "UMask=0077",
    "NoNewPrivileges=yes",
    "ProtectSystem=strict",
    "ProtectHome=tmpfs",
    `BindPaths=${account.home}`,
    `ReadWritePaths=${account.home}`,
    "PrivateTmp=yes",
    "ProtectKernelTunables=yes",
    "ProtectKernelModules=yes",
    "ProtectControlGroups=yes",
    "RestrictSUIDSGID=yes",
    "LockPersonality=yes",
  ];
}

export function renderSystemdUnits({
  layout,
  account,
  nodePath,
  serverEntry,
  companionEntry,
  origin,
  chiselPath,
}) {
  assertServiceAccount(account);
  for (const [label, path] of [
    ["Node executable", nodePath],
    ["Server entry", serverEntry],
    ["Companion entry", companionEntry],
    ...(chiselPath ? [["Chisel executable", chiselPath]] : []),
  ])
    assertSystemdPath(path, label);
  const normalizedOrigin = origin ? normalizeHttpsOrigin(origin) : undefined;
  const nodeDirectory = nodePath.slice(0, nodePath.lastIndexOf("/")) || "/";
  const path = [
    nodeDirectory,
    `${account.home}/.local/bin`,
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
  ].join(":");
  const { server, companion } = layout.units;
  const render = (unitName, sections) =>
    [
      systemdUnitMarker(unitName),
      ...sections.flatMap(([title, lines]) => ["", `[${title}]`, ...lines]),
      "",
    ].join("\n");
  const serverUnit = render(server.name, [
    [
      "Unit",
      [
        `Description=Synara host server (${layout.label})`,
        "After=network-online.target",
        "Wants=network-online.target",
      ],
    ],
    [
      "Service",
      [
        "Type=simple",
        ...hardening(account),
        `Environment=HOME=${account.home}`,
        `Environment=PATH=${path}`,
        // BOTN-D01: publish the loopback credential to server-runtime.json.
        "Environment=SYNARA_HOST_COMPANION=1",
        `ExecStart=${nodePath} ${serverEntry} --mode web --home-dir ${layout.dataHome} --host 127.0.0.1 --port ${layout.serverPort} --no-browser`,
        "Restart=on-failure",
        "RestartSec=5",
      ],
    ],
    ["Install", ["WantedBy=multi-user.target"]],
  ]);
  const companionUnit = render(companion.name, [
    [
      "Unit",
      [
        `Description=Synara host companion (${layout.label})`,
        `After=network-online.target ${server.name}`,
        `Wants=network-online.target ${server.name}`,
      ],
    ],
    [
      "Service",
      [
        "Type=simple",
        ...hardening(account),
        `Environment=HOME=${account.home}`,
        `Environment=PATH=${path}`,
        `Environment=SYNARA_MOBILE_HOME=${layout.mobileHome}`,
        `Environment=SYNARA_MOBILE_PORT=${layout.companionPort}`,
        `Environment=SYNARA_MOBILE_DESKTOP_HOME=${layout.dataHome}`,
        ...(normalizedOrigin ? [`Environment=SYNARA_MOBILE_ORIGIN=${normalizedOrigin}`] : []),
        ...(chiselPath ? [`Environment=SYNARA_MOBILE_CHISEL_PATH=${chiselPath}`] : []),
        `ExecStart=${nodePath} ${companionEntry}`,
        "Restart=on-failure",
        "RestartSec=5",
      ],
    ],
    ["Install", ["WantedBy=multi-user.target"]],
  ]);
  return { server: serverUnit, companion: companionUnit };
}

export function parseSystemctlShow(output) {
  const properties = {};
  for (const line of String(output ?? "").split("\n")) {
    const index = line.indexOf("=");
    if (index > 0) properties[line.slice(0, index)] = line.slice(index + 1);
  }
  return properties;
}

export function isRunningUnit(show) {
  return RUNNING_STATES.has(show?.ActiveState);
}

/**
 * Decides what an install does per unit. A running unit is never restarted:
 * restarting the server kills its agents, so a changed unit file is written and
 * reported as pending until the operator restarts it.
 */
export function planLinuxInstall(units) {
  return units.map(({ name, path, desired, existing, show }) => {
    if (existing !== null && existing !== undefined && !isOwnedSystemdUnit(existing, name))
      throw new Error(`Unit file is not managed by Synara: ${path}`);
    const fragment = show?.FragmentPath;
    if (fragment && fragment !== path)
      throw new Error(`Unit ${name} is defined outside its managed path: ${fragment}`);
    if (show?.LoadState === "masked") throw new Error(`Unit ${name} is masked`);
    const running = isRunningUnit(show);
    const write = existing !== desired;
    return {
      name,
      path,
      write,
      start: !running,
      pendingRestart: running && write,
    };
  });
}
