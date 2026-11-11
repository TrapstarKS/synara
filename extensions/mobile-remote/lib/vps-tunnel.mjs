import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { validateVpsConnection } from "./vps-connection.mjs";

export function vpsTunnelArguments(configuration, port = 58091) {
  const validated = validateVpsConnection(configuration);
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid local mobile companion port");
  return [
    "client",
    "--fingerprint",
    validated.fingerprint,
    "--keepalive",
    "25s",
    "--max-retry-interval",
    "30s",
    validated.tunnelUrl,
    `R:127.0.0.1:${validated.reversePort}:127.0.0.1:${port}`,
  ];
}

export function startVpsTunnel({
  configuration,
  binaryPath,
  port = 58091,
  log = console.error,
  spawnProcess = spawn,
}) {
  const args = vpsTunnelArguments(configuration, port);
  if (typeof binaryPath !== "string" || !isAbsolute(binaryPath))
    throw new Error("A provisioned Chisel binary is required for the VPS connection");
  let current;
  let retry;
  let stopped = false;
  let delay = 5_000;
  const launch = () => {
    if (stopped) return;
    const started = Date.now();
    let child;
    try {
      child = spawnProcess(
        process.execPath,
        [fileURLToPath(new URL("./vps-tunnel-runner.mjs", import.meta.url)), binaryPath, ...args],
        {
          env: { ...process.env, ELECTRON_RUN_AS_NODE: "1", AUTH: configuration.auth },
          windowsHide: true,
          stdio: ["pipe", "ignore", "ignore"],
        },
      );
    } catch {
      schedule();
      return;
    }
    current = child;
    // The runner observes EOF even if the companion crashes or is killed.
    child.stdin?.on("error", () => {});
    child.on("error", () => {});
    child.once("close", () => {
      if (current !== child) return;
      current = undefined;
      if (Date.now() - started >= 60_000) delay = 5_000;
      schedule();
    });
  };
  const schedule = () => {
    if (stopped || retry) return;
    log(`VPS tunnel unavailable; retrying in ${delay / 1000}s`);
    retry = setTimeout(() => {
      retry = undefined;
      launch();
    }, delay);
    retry.unref();
    delay = Math.min(delay * 2, 60_000);
  };
  launch();
  return () => {
    if (stopped) return;
    stopped = true;
    clearTimeout(retry);
    retry = undefined;
    current?.stdin?.end();
  };
}
