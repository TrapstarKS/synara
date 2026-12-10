import type { ChildProcess } from "node:child_process";
import * as FS from "node:fs";
import { dirname, join } from "node:path";
import { probeMobileCompanion } from "@synara/shared/mobileCompanionHealth";
import { resolveWindowsTaskkillExecutable } from "@synara/shared/platformEnvironment";
import { spawnProcess } from "@synara/shared/processRuntime";

export { probeMobileCompanion } from "@synara/shared/mobileCompanionHealth";

// Login, updates and wake can temporarily leave Tailscale unavailable or the
// previous companion holding its lock. Back off, but never abandon recovery.
const MIN_HEALTHY_RUN_MS = 60_000;
const INITIAL_RESTART_DELAY_MS = 5_000;
const MAX_RESTART_DELAY_MS = 60_000;
const SHUTDOWN_GRACE_MS = 5_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;
const STARTUP_GRACE_MS = 120_000;
const HEALTH_INTERVAL_MS = 15_000;
const MAX_HEALTH_FAILURES = 3;

/** Path to the owner-private bridge secret file; the secret itself never enters an env. */
export const MOBILE_BRIDGE_SECRET_FILE_ENV = "SYNARA_MOBILE_BRIDGE_SECRET_FILE";

export interface MobileCompanionOptions {
  readonly entry: string;
  readonly directory?: string;
  readonly desktopHome?: string;
  readonly desktopExecutable?: string;
  readonly port?: number;
  readonly tunnelPath?: string;
  readonly bridgeSecretFile?: string;
  /** Seals peer credentials in the companion's state; sent over stdin, never env. */
  readonly stateKey?: string | undefined;
  readonly log: (message: string) => void;
  /** Test seam; defaults to the running platform. */
  readonly platform?: NodeJS.Platform;
  /**
   * Called once per holder PID when the companion refuses to start because another mobile
   * service holds its lock. Resolves true when that holder was retired, so the next start
   * can take the lock.
   */
  readonly retireLockHolder?: (holderPid: number) => Promise<boolean>;
}

const LOCK_HOLDER_PATTERN = /Mobile service already running \(PID (\d+)\)/;
const STDERR_TAIL_LIMIT = 4096;

/** The PID in the companion's lock refusal, or null when the output has none. */
export function parseLockHolderPid(output: string): number | null {
  const pid = Number(LOCK_HOLDER_PATTERN.exec(output)?.[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Force-stops an owned child and its descendants (the Chisel tunnel). On Windows a
 * plain kill terminates only the direct child, so the tree goes through the system
 * `taskkill /T /F`, resolved without PATH; the direct kill stays as the fallback.
 */
function forceStopOwnedTree(
  child: ChildProcess,
  platform: NodeJS.Platform,
  ownsLiveChild: () => boolean,
  log: (message: string) => void,
): void {
  if (platform !== "win32" || child.pid === undefined) {
    child.kill();
    return;
  }
  const fallback = (reason: string) => {
    if (!ownsLiveChild()) return;
    log(`mobile companion tree stop failed (${reason}); killing owned child`);
    child.kill();
  };
  try {
    const killer = spawnProcess(
      resolveWindowsTaskkillExecutable(),
      ["/pid", String(child.pid), "/T", "/F"],
      { stdio: "ignore" },
    );
    killer.once("error", (error) => fallback(error.message));
    killer.once("close", (code) => {
      if (code !== 0) fallback(`exit ${code ?? "null"}`);
    });
  } catch (error) {
    fallback(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Runs the bundled phone companion for as long as the desktop app lives. It
 * discovers this backend itself, so backend restarts on a new port are followed.
 */
export function startMobileCompanion(options: MobileCompanionOptions): () => Promise<void> {
  const port = options.port ?? Number(process.env.SYNARA_MOBILE_PORT ?? 58091);
  const platform = options.platform ?? process.platform;
  let child: ChildProcess | null = null;
  let timer: NodeJS.Timeout | undefined;
  let stopChild: (() => void) | undefined;
  let stopped = false;
  let stopping: Promise<void> | undefined;
  let restartDelay = INITIAL_RESTART_DELAY_MS;
  const askedHolders = new Set<number>();

  const scheduleRestart = () => {
    if (stopped || timer) return;
    const delay = restartDelay;
    restartDelay = Math.min(restartDelay * 2, MAX_RESTART_DELAY_MS);
    options.log(`mobile companion retry in ${delay / 1000}s`);
    timer = setTimeout(() => {
      timer = undefined;
      spawn();
    }, delay);
    timer.unref();
  };

  const spawn = () => {
    if (stopped || !FS.existsSync(options.entry)) return;
    const startedAt = Date.now();
    let current: ChildProcess;
    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        SYNARA_MOBILE_PARENT_STDIN: "1",
        ...(options.stateKey ? { SYNARA_MOBILE_STATE_KEY_STDIN: "1" } : {}),
        ...(options.directory ? { SYNARA_MOBILE_HOME: options.directory } : {}),
        ...(options.desktopHome ? { SYNARA_MOBILE_DESKTOP_HOME: options.desktopHome } : {}),
        ...(options.desktopExecutable
          ? { SYNARA_MOBILE_DESKTOP_EXECUTABLE: options.desktopExecutable }
          : {}),
        ...(options.port !== undefined ? { SYNARA_MOBILE_PORT: String(options.port) } : {}),
        SYNARA_MOBILE_CHISEL_PATH:
          process.env.SYNARA_MOBILE_CHISEL_PATH ||
          options.tunnelPath ||
          join(
            dirname(options.entry),
            "bin",
            process.platform === "win32" ? "chisel.exe" : "chisel",
          ),
      };
      // Never forward an inherited path: only this launch's file is trusted.
      delete env[MOBILE_BRIDGE_SECRET_FILE_ENV];
      if (options.bridgeSecretFile) env[MOBILE_BRIDGE_SECRET_FILE_ENV] = options.bridgeSecretFile;
      current = spawnProcess(process.execPath, [options.entry], {
        env,
        // Stdin stays open: EOF stops the companion if this process dies.
        stdio: ["pipe", "ignore", "pipe"],
      });
    } catch (error) {
      options.log(
        `mobile companion failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      scheduleRestart();
      return;
    }
    child = current;
    if (options.stateKey) current.stdin?.write(`${options.stateKey}\n`);
    const lifetime = new AbortController();
    let healthTimer: NodeJS.Timeout | undefined;
    let shutdownTimer: NodeJS.Timeout | undefined;
    let shuttingDown = false;
    let ready = false;
    let failures = 0;
    const ownsLiveChild = () =>
      child === current && current.exitCode === null && current.signalCode === null;
    const stopHealth = () => {
      clearTimeout(healthTimer);
      healthTimer = undefined;
      lifetime.abort();
    };
    const shutdown = () => {
      stopHealth();
      if (shuttingDown || !ownsLiveChild()) return;
      shuttingDown = true;
      // Reuse the parent-stdin shutdown path. Never signal a PID discovered from
      // a lock or listener; only this still-owned child can be force-stopped.
      current.stdin?.end();
      shutdownTimer = setTimeout(() => {
        if (ownsLiveChild()) forceStopOwnedTree(current, platform, ownsLiveChild, options.log);
      }, SHUTDOWN_GRACE_MS);
      shutdownTimer.unref();
    };
    stopChild = shutdown;
    const checkHealth = async () => {
      healthTimer = undefined;
      if (stopped || lifetime.signal.aborted || !ownsLiveChild()) return;
      const healthy = await probeMobileCompanion(port, lifetime.signal);
      if (stopped || lifetime.signal.aborted || !ownsLiveChild()) return;
      if (healthy) {
        ready = true;
        failures = 0;
      } else if (ready || Date.now() - startedAt >= STARTUP_GRACE_MS) {
        failures += 1;
        if (failures >= MAX_HEALTH_FAILURES) {
          options.log("mobile companion unresponsive; restarting owned child");
          shutdown();
          return;
        }
      }
      // Schedule after completion so a slow probe never overlaps another one.
      healthTimer = setTimeout(() => void checkHealth(), HEALTH_INTERVAL_MS);
      healthTimer.unref();
    };
    healthTimer = setTimeout(() => void checkHealth(), HEALTH_INTERVAL_MS);
    healthTimer.unref();
    let stderrTail = "";
    current.stderr?.setEncoding("utf8");
    current.stderr?.on("data", (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LIMIT);
      options.log(`mobile companion: ${chunk.trim()}`);
    });
    current.on("error", (error) => options.log(`mobile companion failed: ${error.message}`));
    current.once("exit", stopHealth);
    // close also follows a failed spawn, which need not emit exit, and waits
    // for the child's pipes to finish before starting a replacement.
    current.once("close", (code, signal) => {
      stopHealth();
      clearTimeout(shutdownTimer);
      if (child !== current) return;
      child = null;
      stopChild = undefined;
      options.log(`mobile companion exited code=${code ?? "null"} signal=${signal ?? "null"}`);
      if (Date.now() - startedAt >= MIN_HEALTHY_RUN_MS) {
        restartDelay = INITIAL_RESTART_DELAY_MS;
      }
      const holderPid = parseLockHolderPid(stderrTail);
      if (holderPid === null || !options.retireLockHolder || askedHolders.has(holderPid)) {
        scheduleRestart();
        return;
      }
      // Ask once per holder; an unrelated or still-running holder keeps the backoff.
      askedHolders.add(holderPid);
      void options
        .retireLockHolder(holderPid)
        .then(
          (retired) => {
            if (retired) restartDelay = INITIAL_RESTART_DELAY_MS;
          },
          (error: unknown) =>
            options.log(
              `mobile companion could not inspect the lock holder: ${error instanceof Error ? error.message : String(error)}`,
            ),
        )
        .finally(scheduleRestart);
    });
  };

  spawn();
  return () => {
    if (stopping) return stopping;
    stopped = true;
    clearTimeout(timer);
    timer = undefined;
    const current = child;
    if (!current) return Promise.resolve();
    stopping = new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timeout);
        current.removeListener("close", onClose);
        if (error) reject(error);
        else resolve();
      };
      const onClose = () => finish();
      const timeout = setTimeout(
        () => finish(new Error("The mobile companion did not stop")),
        SHUTDOWN_TIMEOUT_MS,
      );
      timeout.unref();
      current.once("close", onClose);
    }).finally(() => {
      stopping = undefined;
    });
    stopChild?.();
    return stopping;
  };
}
