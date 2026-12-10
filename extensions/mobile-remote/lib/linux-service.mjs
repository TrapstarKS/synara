import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createConnection } from "node:net";
import {
  LINUX_HOST_DEFAULT_USER,
  assertServiceAccount,
  assertSystemdPath,
  isOwnedSystemdUnit,
  linuxHostLayout,
  parsePasswdEntry,
  parseSystemctlShow,
  planLinuxInstall,
  readUnitEnvironment,
  renderSystemdUnits,
} from "./service-config.mjs";

const SHOW_PROPERTIES = "LoadState,ActiveState,SubState,MainPID,FragmentPath";

function defaultRun(command, args) {
  return spawnSync(command, args, { encoding: "utf8" });
}

function defaultPortInUse(port) {
  return new Promise((resolvePort) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (value) => {
      socket.destroy();
      resolvePort(value);
    };
    socket.setTimeout(1000, () => done(false));
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
  });
}

/**
 * systemd host services for a Linux computer that runs Synara around the clock.
 * Every side effect goes through `deps` so the flow is testable off Linux.
 */
export async function linuxService({
  command,
  flavor = "production",
  user = LINUX_HOST_DEFAULT_USER,
  origin,
  nodePath,
  serverEntry,
  companionEntry,
  chiselPath,
  deps = {},
}) {
  const {
    run = defaultRun,
    fs: files = fs,
    getuid = () => process.getuid(),
    portInUse = defaultPortInUse,
    log = (line) => console.log(line),
    unitDirectory = "/etc/systemd/system",
  } = deps;
  const systemctl = (...args) => {
    const result = run("systemctl", args);
    if (result.error || result.status !== 0)
      throw new Error(
        `systemctl ${args[0]} failed${result.stderr ? `: ${result.stderr.trim()}` : ""}`,
      );
    return result.stdout ?? "";
  };
  const show = (name) => parseSystemctlShow(systemctl("show", name, "-p", SHOW_PROPERTIES));
  const readUnit = (path) => (files.existsSync(path) ? files.readFileSync(path, "utf8") : null);

  const passwd = run("getent", ["passwd", user]);
  if (passwd.error || ![0, 2].includes(passwd.status))
    throw new Error(`Cannot look up service account: ${user}`);
  if (passwd.status === 2)
    throw new Error(
      `Service account not found: ${user}. Create it first, for example: sudo useradd --system --create-home --home-dir /var/lib/${user} --shell /usr/sbin/nologin ${user}`,
    );
  const account = assertServiceAccount(parsePasswdEntry(passwd.stdout, user));
  const layout = linuxHostLayout({ flavor, account });
  const unitAt = ({ name }) => ({ name, path: `${unitDirectory}/${name}` });
  const serverUnit = unitAt(layout.units.server);
  const companionUnit = unitAt(layout.units.companion);
  const units = [serverUnit, companionUnit];

  if (command === "status") {
    for (const unit of units) {
      const state = show(unit.name);
      if (state.LoadState === "not-found") {
        log(`${unit.name}: not installed`);
        continue;
      }
      const pid = Number(state.MainPID) > 0 ? ` (PID ${state.MainPID})` : "";
      log(`${unit.name}: ${state.ActiveState ?? "unknown"}/${state.SubState ?? "unknown"}${pid}`);
    }
    return;
  }

  if (getuid() !== 0)
    throw new Error("Run install/uninstall with sudo; the services themselves never run as root");

  if (command === "uninstall") {
    // Companion first so the server is never left behind without its owner.
    for (const unit of [companionUnit, serverUnit]) {
      const existing = readUnit(unit.path);
      const state = show(unit.name);
      if (existing !== null && !isOwnedSystemdUnit(existing, unit.name))
        throw new Error(`Unit file is not managed by Synara: ${unit.path}`);
      if (state.FragmentPath && state.FragmentPath !== unit.path)
        throw new Error(
          `Unit ${unit.name} is defined outside its managed path: ${state.FragmentPath}`,
        );
      if (existing === null && state.LoadState === "not-found") continue;
      if (state.LoadState !== "not-found") systemctl("disable", "--now", unit.name);
      if (existing !== null) files.unlinkSync(unit.path);
      log(`Removed ${unit.name}`);
    }
    systemctl("daemon-reload");
    log("Host services removed. The service account, its data and provider logins were preserved.");
    return;
  }

  if (command !== "install") throw new Error(`Unknown command: ${command}`);
  for (const [label, path] of [
    ["Node executable", nodePath],
    ["Server entry", serverEntry],
    ["Companion entry", companionEntry],
    ...(chiselPath ? [["Chisel executable", chiselPath]] : []),
  ]) {
    assertSystemdPath(path, label);
    const stat = files.statSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`Missing ${label.toLowerCase()}: ${path}`);
    // The service account executes these files; nobody else may change them.
    if ((stat.mode & 0o022) !== 0 || ![0, account.uid].includes(stat.uid))
      throw new Error(
        `${label} must be owned by root or ${account.name} and not group/other writable`,
      );
  }
  const existingCompanion = readUnit(companionUnit.path);
  // A reinstall keeps the companion's public origin unless one is given.
  const keptOrigin = isOwnedSystemdUnit(existingCompanion, companionUnit.name)
    ? readUnitEnvironment(existingCompanion).SYNARA_MOBILE_ORIGIN
    : undefined;
  const rendered = renderSystemdUnits({
    layout,
    account,
    nodePath,
    serverEntry,
    companionEntry,
    origin: origin ?? keptOrigin,
    chiselPath,
  });
  const plan = planLinuxInstall([
    {
      ...serverUnit,
      desired: rendered.server,
      existing: readUnit(serverUnit.path),
      show: show(serverUnit.name),
    },
    {
      ...companionUnit,
      desired: rendered.companion,
      existing: existingCompanion,
      show: show(companionUnit.name),
    },
  ]);
  const ports = {
    [serverUnit.name]: layout.serverPort,
    [companionUnit.name]: layout.companionPort,
  };
  for (const step of plan) {
    if (step.start && (await portInUse(ports[step.name])))
      throw new Error(`Port ${ports[step.name]} has a listener outside ${step.name}`);
  }

  const home = files.statSync(account.home, { throwIfNoEntry: false });
  if (!home?.isDirectory() || home.uid !== account.uid)
    throw new Error(
      `Service account home must exist and belong to ${account.name}: ${account.home}`,
    );
  for (const directory of [layout.dataHome, layout.mobileHome]) {
    const stat = files.statSync(directory, { throwIfNoEntry: false });
    if (!stat) {
      files.mkdirSync(directory, { mode: 0o700 });
      files.chownSync(directory, account.uid, account.gid);
      files.chmodSync(directory, 0o700);
    } else if (!stat.isDirectory() || stat.uid !== account.uid || (stat.mode & 0o022) !== 0) {
      throw new Error(
        `${directory} must be a directory owned by ${account.name} and not group/other writable`,
      );
    }
  }

  const byName = { [serverUnit.name]: rendered.server, [companionUnit.name]: rendered.companion };
  for (const step of plan.filter((entry) => entry.write)) {
    const temporary = `${step.path}.synara-tmp`;
    files.writeFileSync(temporary, byName[step.name], { mode: 0o644 });
    files.chmodSync(temporary, 0o644);
    files.renameSync(temporary, step.path);
  }
  if (plan.some((step) => step.write)) systemctl("daemon-reload");
  for (const step of plan) {
    systemctl("enable", step.name);
    if (step.start) {
      systemctl("start", step.name);
      log(`Started ${step.name}`);
    } else if (step.pendingRestart) {
      log(
        `Updated ${step.name}; it is running and was not restarted. Restart it when no agent is working: sudo systemctl restart ${step.name}`,
      );
    } else {
      log(`${step.name} is already running and up to date`);
    }
  }
  log(
    `Provider login stays on this host: sudo -u ${account.name} -H claude login. Then pair with: sudo -u ${account.name} -H env SYNARA_MOBILE_HOME=${layout.mobileHome} ${nodePath} ${companionEntry.replace(/server\.mjs$/, "cli.mjs")} pair`,
  );
}
