import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { assertPrivateWindowsPaths } from "./windows.mjs";

const DEFAULT_DESKTOP_EXECUTABLE = "/Applications/Synara.app/Contents/MacOS/Synara";
const SERVER_ENTRY_SUFFIX = "/apps/server/dist/index.mjs";

const execFileAsync = promisify(execFile);

async function run(command, args) {
  const { stdout } = await execFileAsync(command, args, { encoding: "utf8", timeout: 2_000 });
  return stdout;
}

export function parseProcessTable(output, desktopExecutable) {
  const rows = new Map();
  for (const line of output.split("\n")) {
    const match = line.match(/^\s*([1-9]\d*)\s+([1-9]\d*|0)\s+(.+)$/);
    if (match)
      rows.set(Number(match[1]), {
        pid: Number(match[1]),
        ppid: Number(match[2]),
        command: match[3],
      });
  }
  return [...rows.values()].filter((row) => {
    const parent = rows.get(row.ppid);
    return (
      row.command.startsWith(desktopExecutable + " ") &&
      row.command.includes(SERVER_ENTRY_SUFFIX) &&
      parent?.command === desktopExecutable
    );
  });
}

export function parseDesktopEnvironment(output, expectedHome) {
  const field = (name, pattern) =>
    output.match(new RegExp(`(?:^|\\s)${name}=(${pattern})(?=\\s|$)`))?.[1];
  const port = Number(field("SYNARA_PORT", "[0-9]{1,5}"));
  const token = field("SYNARA_AUTH_TOKEN", "[0-9a-fA-F]{48}");
  const mode = field("SYNARA_MODE", "[^\\s]+") ?? "";
  const home = field("SYNARA_HOME", "[^\\s]+") ?? "";
  if (
    !Number.isInteger(port) ||
    port < 1_024 ||
    port > 65_535 ||
    !token ||
    mode !== "desktop" ||
    resolve(home) !== resolve(expectedHome)
  )
    return null;
  return { port, token };
}

// Before the private runtime file carried the desktop token, macOS read it from the
// server's environment. Keep that path only behind an explicit compatibility flag.
export const LEGACY_PROCESS_DISCOVERY_ENV = "SYNARA_MOBILE_LEGACY_PS_DISCOVERY";

export async function discoverDesktopUpstream({
  desktopExecutable = process.env.SYNARA_MOBILE_DESKTOP_EXECUTABLE || DEFAULT_DESKTOP_EXECUTABLE,
  desktopHome = resolve(process.env.SYNARA_MOBILE_DESKTOP_HOME || join(homedir(), ".synara")),
  exec = run,
  platform = process.platform,
  legacyProcessDiscovery = process.env[LEGACY_PROCESS_DISCOVERY_ENV] === "1",
  log = console.warn,
  ...runtimeOptions
} = {}) {
  try {
    return await discoverRuntimeUpstream({ ...runtimeOptions, desktopHome, platform });
  } catch (error) {
    if (platform !== "darwin" || !legacyProcessDiscovery) throw error;
    log(`Mobile discovery: using legacy process discovery (${LEGACY_PROCESS_DISCOVERY_ENV}).`);
    return discoverProcessUpstream({ desktopExecutable, desktopHome, exec });
  }
}

export async function discoverProcessUpstream({ desktopExecutable, desktopHome, exec = run }) {
  let rows;
  try {
    rows = parseProcessTable(
      await exec("/bin/ps", ["-axo", "pid=,ppid=,command="]),
      desktopExecutable,
    );
  } catch {
    throw new Error("Cannot inspect the local Synara desktop process");
  }
  for (const row of rows) {
    try {
      const environment = parseDesktopEnvironment(
        await exec("/bin/ps", ["eww", "-p", String(row.pid), "-o", "command="]),
        desktopHome,
      );
      if (!environment) continue;
      const listener = (
        await exec("/usr/sbin/lsof", [
          "-nP",
          "-a",
          "-p",
          String(row.pid),
          `-iTCP:${environment.port}`,
          "-sTCP:LISTEN",
          "-t",
        ])
      ).trim();
      if (listener !== String(row.pid)) continue;
      return {
        origin: `http://127.0.0.1:${environment.port}`,
        token: environment.token,
        scope: `desktop:${resolve(desktopHome)}`,
      };
    } catch {}
  }
  throw new Error("Synara.app is not running");
}

export async function discoverRuntimeUpstream({
  desktopHome = resolve(process.env.SYNARA_MOBILE_DESKTOP_HOME || join(homedir(), ".synara")),
  fetchImpl = fetch,
  platform = process.platform,
  assertPrivatePaths = assertPrivateWindowsPaths,
} = {}) {
  const candidates = [];
  for (const kind of ["userdata", "dev"]) {
    const path = join(desktopHome, kind, "server-runtime.json");
    if (!existsSync(path)) continue;
    const entries = [dirname(path), path];
    const inspect = (entry) => {
      const stat = lstatSync(entry);
      if (stat.isSymbolicLink() || !(entry === path ? stat.isFile() : stat.isDirectory()))
        throw new Error("Unsafe Synara runtime path");
      if (platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o077) !== 0))
        throw new Error("Synara runtime must be private to the current user");
      return stat;
    };
    const before = entries.map(inspect);
    if (platform === "win32") {
      await assertPrivatePaths(entries);
      // Rotation or replacement while PowerShell runs requires a fresh validation.
      for (const [index, entry] of entries.entries()) {
        const after = inspect(entry);
        if (after.dev !== before[index].dev || after.ino !== before[index].ino)
          throw new Error("Synara runtime path changed during validation");
      }
    }
    const state = JSON.parse(readFileSync(path, "utf8"));
    if (
      state.version !== 1 ||
      !Number.isSafeInteger(state.pid) ||
      state.pid <= 0 ||
      !Number.isInteger(state.port) ||
      state.port < 1024 ||
      state.port > 65535 ||
      typeof state.externalMcpRuntimeSecret !== "string" ||
      state.externalMcpRuntimeSecret.length < 32
    )
      throw new Error("Invalid Synara runtime state");
    if (!/^[a-f0-9]{48}$/i.test(state.desktopAuthToken ?? "")) continue;
    try {
      process.kill(state.pid, 0);
    } catch (error) {
      if (error.code === "ESRCH") continue;
      if (error.code !== "EPERM") throw error;
    }
    candidates.push(state);
  }
  if (!candidates.length) throw new Error("Open an updated Synara desktop to enable mobile access");
  if (candidates.length > 1)
    throw new Error("Multiple Synara desktops found; use a separate desktop home");
  const state = candidates[0];
  const target = fixedTarget(state.origin, state.desktopAuthToken);
  if (Number(new URL(target.origin).port) !== state.port) throw new Error("Invalid runtime port");
  // A recycled PID or port must not receive the desktop credential.
  const nonce = randomBytes(24).toString("base64url");
  const response = await fetchImpl(new URL("/api/mcp/external/runtime-challenge", target.origin), {
    method: "POST",
    headers: { "x-synara-runtime-challenge": nonce },
    signal: AbortSignal.timeout(2000),
    redirect: "error",
  });
  const body = await response.json();
  const expected = createHmac("sha256", state.externalMcpRuntimeSecret)
    .update("synara.external-mcp.runtime\0")
    .update(nonce)
    .digest("base64url");
  if (
    !response.ok ||
    typeof body.proof !== "string" ||
    body.proof.length !== expected.length ||
    !timingSafeEqual(Buffer.from(body.proof), Buffer.from(expected))
  )
    throw new Error("Cannot verify the running Synara instance");
  return { ...target, scope: `desktop:${resolve(desktopHome)}` };
}

function fixedTarget(origin, token) {
  const url = new URL(origin);
  if (
    url.protocol !== "http:" ||
    !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    url.username ||
    url.password
  )
    throw new Error("SYNARA_MOBILE_UPSTREAM must be a loopback HTTP origin");
  return { origin: url.origin, token: token || undefined, scope: url.origin };
}

export function createUpstreamResolver({
  upstream,
  token,
  discover = discoverDesktopUpstream,
  cacheMs = 2_000,
  failureCacheMs = 3_000,
  now = Date.now,
} = {}) {
  const fixed = upstream ? fixedTarget(upstream, token) : null;
  let cached,
    pending,
    failure,
    expiresAt = 0,
    failureExpiresAt = 0;
  const invalidate = () => {
    cached = undefined;
    pending = undefined;
    expiresAt = 0;
  };
  return {
    resolve({ fresh = false } = {}) {
      if (fixed) return fixed;
      if (fresh) {
        invalidate();
        failure = undefined;
      }
      if (pending) return pending;
      if (cached && now() < expiresAt) return cached;
      // A short negative cache keeps request bursts from re-running ps/lsof while
      // the desktop is down; invalidate() keeps it, fresh discovery clears it.
      if (failure && now() < failureExpiresAt) return Promise.reject(failure);
      failure = undefined;
      const remember = (error) => {
        failure = error;
        failureExpiresAt = now() + failureCacheMs;
      };
      const discovered = discover();
      if (typeof discovered?.then === "function") {
        const current = Promise.resolve(discovered).then(
          (target) => {
            if (pending === current) {
              pending = undefined;
              failure = undefined;
              cached = target;
              expiresAt = now() + cacheMs;
            }
            return target;
          },
          (error) => {
            if (pending === current) {
              invalidate();
              remember(error);
            }
            throw error;
          },
        );
        pending = current;
        return current;
      }
      // Injected synchronous discovery stays supported.
      cached = discovered;
      expiresAt = now() + cacheMs;
      return cached;
    },
    invalidate,
  };
}
