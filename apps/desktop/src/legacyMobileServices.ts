// FILE: legacyMobileServices.ts
// Purpose: Retires an old login-started phone companion that holds the app companion's lock.
// Layer: Desktop runtime (macOS LaunchAgents, Windows Task Scheduler)

import * as FS from "node:fs/promises";
import * as Path from "node:path";
import { resolveWindowsPowerShellExecutable } from "@synara/shared/platformEnvironment";
import { execProcessFile } from "@synara/shared/processRuntime";

import { buildPowerShellExecArgs } from "./electronUpdaterSecurity";

/**
 * LaunchAgent labels earlier companions installed. Only these exact labels are ever
 * inspected or stopped; any other process holding the lock is left alone.
 */
export const LEGACY_MOBILE_LAUNCH_AGENTS = [
  "com.synara.vps.companion",
  "com.synara.mobile.companion",
  "com.synara.mobile.backend",
] as const;
/** The Windows login task `service.mjs install` registers at the root task folder. */
export const LEGACY_MOBILE_WINDOWS_TASK = "Synara Mobile Remote";
/** A retired plist keeps its content under this suffix; nothing is deleted. */
export const RETIRED_SERVICE_SUFFIX = ".disabled-by-synara";
/** Companions that serve the multi-device bridge contain this route. */
const BRIDGE_ROUTE_MARKER = "/mobile/bridge";
const COMMAND_TIMEOUT_MS = 15_000;

export interface LegacyServiceCommandResult {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

/** Every effect goes through this seam, so tests replace launchctl/PowerShell and files. */
export interface LegacyServiceHost {
  readonly platform: NodeJS.Platform;
  readonly uid: number | undefined;
  readonly homeDirectory: string;
  run(command: string, args: ReadonlyArray<string>): Promise<LegacyServiceCommandResult>;
  readText(path: string): Promise<string | null>;
  exists(path: string): Promise<boolean>;
  rename(from: string, to: string): Promise<void>;
}

export interface RetireLegacyMobileServiceInput {
  /** PID the companion reported in `Mobile service already running (PID …)`. */
  readonly holderPid: number;
  /** Root of the installed app; a service running from inside it is the app's own. */
  readonly appRoot: string;
  /** The companion's `server.lock`, which names the holder's entry script. */
  readonly lockPath: string;
  readonly host: LegacyServiceHost;
  readonly log: (message: string) => void;
}

/** The installed app's root: the `.app` bundle on macOS, the install directory elsewhere. */
export function packagedAppRoot(resourcesPath: string, platform: NodeJS.Platform): string {
  return platform === "darwin"
    ? Path.resolve(resourcesPath, "..", "..")
    : Path.dirname(Path.resolve(resourcesPath));
}

function pathApi(platform: NodeJS.Platform) {
  return platform === "win32" ? Path.win32 : Path.posix;
}

function normalized(platform: NodeJS.Platform, value: string): string {
  const resolved = pathApi(platform).resolve(value);
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(platform: NodeJS.Platform, left: string, right: string): boolean {
  return normalized(platform, left) === normalized(platform, right);
}

function isInside(platform: NodeJS.Platform, root: string, target: string): boolean {
  const api = pathApi(platform);
  const relative = api.relative(normalized(platform, root), normalized(platform, target));
  return relative === "" || (!relative.startsWith("..") && !api.isAbsolute(relative));
}

interface LockOwner {
  readonly pid: number;
  readonly entryPath?: string;
}

/** Same formats as the companion's lock: JSON with an entry path, or a bare legacy PID. */
async function readLockOwner(host: LegacyServiceHost, lockPath: string): Promise<LockOwner | null> {
  const raw = (await host.readText(lockPath))?.trim();
  if (!raw) return null;
  if (/^\d+$/.test(raw)) return { pid: Number(raw) };
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; entryPath?: unknown };
    if (typeof parsed.pid !== "number" || !Number.isSafeInteger(parsed.pid)) return null;
    return {
      pid: parsed.pid,
      ...(typeof parsed.entryPath === "string" && parsed.entryPath
        ? { entryPath: parsed.entryPath }
        : {}),
    };
  } catch {
    return null;
  }
}

async function bridgeNote(host: LegacyServiceHost, script: string | undefined): Promise<string> {
  const source = script ? await host.readText(script) : null;
  if (source === null) return "its companion script could not be read";
  return source.includes(BRIDGE_ROUTE_MARKER)
    ? "it was not started by this app"
    : "it has no multi-device bridge and was not started by this app";
}

const SCRIPT_PATTERN = /\.(?:mjs|cjs|js)$/i;

interface LoadedLaunchAgent {
  readonly pid: number | null;
  readonly program: string | undefined;
  readonly script: string | undefined;
}

function parseLaunchAgent(output: string): LoadedLaunchAgent {
  const field = (name: string) => new RegExp(`^\\t${name} = (.+)$`, "m").exec(output)?.[1];
  const block = /^\targuments = \{\n([\s\S]*?)^\t\}/m.exec(output)?.[1] ?? "";
  const args = block
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const pid = Number(field("pid"));
  return {
    pid: Number.isSafeInteger(pid) && pid > 0 ? pid : null,
    program: field("program"),
    script: args.findLast((arg) => SCRIPT_PATTERN.test(arg)),
  };
}

async function retireMacLaunchAgent(
  input: RetireLegacyMobileServiceInput,
  owner: LockOwner | null,
): Promise<string[]> {
  const { host, log } = input;
  if (host.uid === undefined) return [];
  const domain = `gui/${host.uid}`;
  for (const label of LEGACY_MOBILE_LAUNCH_AGENTS) {
    const printed = await host.run("/bin/launchctl", ["print", `${domain}/${label}`]);
    if (printed.code !== 0) continue;
    const job = parseLaunchAgent(printed.stdout);
    const runs = job.script ?? job.program;
    const holds =
      job.pid === input.holderPid ||
      (job.pid !== null &&
        owner?.entryPath !== undefined &&
        job.script !== undefined &&
        samePath(host.platform, owner.entryPath, job.script));
    if (!holds) continue;
    if (!runs || isInside(host.platform, input.appRoot, runs)) {
      log(`mobile companion lock is held by ${label} from this app; leaving it running`);
      return [];
    }
    const reason = await bridgeNote(host, job.script);
    const stopped = await host.run("/bin/launchctl", ["bootout", `${domain}/${label}`]);
    if (stopped.code !== 0) {
      log(`mobile companion could not stop legacy ${label}: ${stopped.stderr.trim()}`);
      return [];
    }
    const plist = Path.join(host.homeDirectory, "Library", "LaunchAgents", `${label}.plist`);
    let moved = "";
    if (await host.exists(plist)) {
      let target = `${plist}${RETIRED_SERVICE_SUFFIX}`;
      if (await host.exists(target)) target = `${plist}.${Date.now()}${RETIRED_SERVICE_SUFFIX}`;
      try {
        await host.rename(plist, target);
        moved = `; moved ${plist} to ${target}`;
      } catch (error) {
        moved = `; could not move ${plist}: ${error instanceof Error ? error.message : String(error)}`;
      }
    }
    log(`mobile companion retired legacy LaunchAgent ${label} (${runs}): ${reason}${moved}`);
    return [label];
  }
  log(`mobile companion lock is held by PID ${input.holderPid}, not a known legacy service`);
  return [];
}

// Read-only query: the exact task at the root folder, as one JSON line.
const WINDOWS_TASK_QUERY = `
$task = Get-ScheduledTask | Where-Object { $_.TaskName -eq '${LEGACY_MOBILE_WINDOWS_TASK}' -and $_.TaskPath -eq '\\' }
if (-not $task) { 'null' } else {
  @{ state = $task.State.ToString(); actions = @($task.Actions | ForEach-Object { @{ execute = [string]$_.Execute; arguments = [string]$_.Arguments } }) } | ConvertTo-Json -Compress -Depth 4
}`;
// Disabled first, so the task's restart-on-failure cannot bring it back once stopped.
// The companion child stops on its parent's stdin EOF; nothing else is signalled.
const WINDOWS_TASK_RETIRE = `
$task = Get-ScheduledTask | Where-Object { $_.TaskName -eq '${LEGACY_MOBILE_WINDOWS_TASK}' -and $_.TaskPath -eq '\\' }
if ($task) {
  $task | Disable-ScheduledTask | Out-Null
  $task | Stop-ScheduledTask
}`;

interface WindowsTask {
  readonly state: string;
  readonly actions: ReadonlyArray<{ readonly execute: string; readonly arguments: string }>;
}

function parseWindowsTask(stdout: string): WindowsTask | null {
  try {
    const parsed = JSON.parse(stdout.trim()) as Partial<WindowsTask> | null;
    if (!parsed || typeof parsed.state !== "string" || !Array.isArray(parsed.actions)) return null;
    return parsed as WindowsTask;
  } catch {
    return null;
  }
}

async function retireWindowsTask(
  input: RetireLegacyMobileServiceInput,
  owner: LockOwner | null,
): Promise<string[]> {
  const { host, log } = input;
  const powershell = resolveWindowsPowerShellExecutable();
  const queried = await host.run(powershell, buildPowerShellExecArgs(WINDOWS_TASK_QUERY));
  const task = queried.code === 0 ? parseWindowsTask(queried.stdout) : null;
  const action = task?.actions.length === 1 ? task.actions[0] : undefined;
  if (!task || !action) {
    log(`mobile companion lock is held by PID ${input.holderPid}, not a known legacy service`);
    return [];
  }
  const script = /^\s*"([^"]+)"/.exec(action.arguments)?.[1];
  const runs = script ?? action.execute;
  if (!runs || isInside(host.platform, input.appRoot, runs)) {
    log(`mobile companion lock is held by the ${LEGACY_MOBILE_WINDOWS_TASK} task from this app`);
    return [];
  }
  const companion = script ? Path.win32.join(Path.win32.dirname(script), "server.mjs") : undefined;
  // The lock names the holder's script. An older companion wrote only a PID; then the
  // running task is the holder, since one mobile home has a single lock.
  const holds =
    owner?.pid === input.holderPid &&
    (owner.entryPath !== undefined
      ? companion !== undefined && samePath(host.platform, owner.entryPath, companion)
      : task.state === "Running");
  if (!holds) {
    log(`mobile companion lock is held by PID ${input.holderPid}, not the legacy task`);
    return [];
  }
  const reason = await bridgeNote(host, companion);
  const retired = await host.run(powershell, buildPowerShellExecArgs(WINDOWS_TASK_RETIRE));
  if (retired.code !== 0) {
    log(`mobile companion could not stop the legacy task: ${retired.stderr.trim()}`);
    return [];
  }
  log(
    `mobile companion disabled and stopped legacy task ${LEGACY_MOBILE_WINDOWS_TASK} (${runs}): ${reason}`,
  );
  return [LEGACY_MOBILE_WINDOWS_TASK];
}

/**
 * When another mobile service holds the companion lock, retires it only if it is one of
 * the known legacy login services running from outside this app. Returns what was retired.
 */
export async function retireLegacyMobileService(
  input: RetireLegacyMobileServiceInput,
): Promise<string[]> {
  const owner = await readLockOwner(input.host, input.lockPath);
  if (input.host.platform === "darwin") return retireMacLaunchAgent(input, owner);
  if (input.host.platform === "win32") return retireWindowsTask(input, owner);
  return [];
}

/** The real host: launchctl/PowerShell through the shared process boundary. */
export function createLegacyServiceHost(options: {
  readonly homeDirectory: string;
  readonly platform?: NodeJS.Platform;
}): LegacyServiceHost {
  const platform = options.platform ?? process.platform;
  return {
    platform,
    uid: typeof process.getuid === "function" ? process.getuid() : undefined,
    homeDirectory: options.homeDirectory,
    run: (command, args) =>
      new Promise((resolve) => {
        try {
          execProcessFile(
            command,
            args,
            { encoding: "utf8", timeout: COMMAND_TIMEOUT_MS, maxBuffer: 1024 * 1024, platform },
            (error, stdout, stderr) => {
              const code = error ? (typeof error.code === "number" ? error.code : -1) : 0;
              resolve({
                code,
                stdout: String(stdout),
                stderr: String(stderr || error?.message || ""),
              });
            },
          );
        } catch (error) {
          resolve({ code: -1, stdout: "", stderr: error instanceof Error ? error.message : "" });
        }
      }),
    readText: (path) => FS.readFile(path, "utf8").catch(() => null),
    exists: (path) =>
      FS.access(path).then(
        () => true,
        () => false,
      ),
    rename: (from, to) => FS.rename(from, to),
  };
}
