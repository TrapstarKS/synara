import { spawn } from "node:child_process";
import { isAbsolute, win32 } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { validateVpsConnection, writeVpsSshFiles } from "./vps-connection.mjs";

export function nativeSshPath(platform = process.platform, env = process.env) {
  const path =
    env.SYNARA_MOBILE_SSH_PATH ||
    (platform === "win32"
      ? win32.join(env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe")
      : "/usr/bin/ssh");
  if (!(platform === "win32" ? win32.isAbsolute(path) : isAbsolute(path)))
    throw new Error("The native SSH executable must have an absolute path");
  return path;
}

export function sshTunnelArguments(configuration, files, port = 58091) {
  const { ssh, reversePort } = validateVpsConnection(configuration);
  if (!ssh || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid SSH tunnel configuration or local port");
  if (!isAbsolute(files.privateKey) || !isAbsolute(files.knownHosts))
    throw new Error("SSH credential files must have absolute paths");
  const knownHosts = JSON.stringify(files.knownHosts);
  return [
    "-NT",
    "-F",
    "none",
    "-oBatchMode=yes",
    "-oStrictHostKeyChecking=yes",
    "-oIdentitiesOnly=yes",
    "-oExitOnForwardFailure=yes",
    "-oServerAliveInterval=25",
    "-oServerAliveCountMax=3",
    "-oUpdateHostKeys=no",
    `-oGlobalKnownHostsFile=${knownHosts}`,
    "-i",
    files.privateKey,
    `-oUserKnownHostsFile=${knownHosts}`,
    "-p",
    String(ssh.port),
    `-R127.0.0.1:${reversePort}:127.0.0.1:${port}`,
    `${ssh.user}@${ssh.host}`,
  ];
}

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

const CREDENTIAL_LINE = /auth|passw|token|secret|credential|private key|cookie|bearer/i;

// Tunnel stderr is untrusted: keep only short, credential-free diagnostics without local paths.
export function tunnelLogLine(line, { secrets = [], directory } = {}) {
  if (secrets.some((secret) => secret && line.includes(secret)) || CREDENTIAL_LINE.test(line))
    return undefined;
  let text = line
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .trim();
  if (directory) text = text.replaceAll(directory, "<private>");
  return text ? `VPS tunnel: ${text.slice(0, 300)}` : undefined;
}

export function startVpsTunnel({
  configuration,
  binaryPath,
  directory,
  port = 58091,
  log = console.error,
  spawnProcess = spawn,
}) {
  const validated = validateVpsConnection(configuration);
  if (validated.ssh && (typeof directory !== "string" || !isAbsolute(directory)))
    throw new Error("SSH requires an absolute private mobile directory");
  const executable = validated.ssh ? nativeSshPath() : binaryPath;
  const args = validated.ssh
    ? sshTunnelArguments(validated, writeVpsSshFiles(directory, validated), port)
    : vpsTunnelArguments(validated, port);
  if (typeof executable !== "string" || !isAbsolute(executable))
    throw new Error("A provisioned Chisel binary is required for the VPS connection");
  const secrets = [validated.auth, validated.auth.split(":")[1]];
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
        [
          fileURLToPath(new URL("./vps-tunnel-runner.mjs", import.meta.url)),
          ...(validated.ssh ? ["--ssh"] : []),
          executable,
          ...args,
        ],
        {
          // AUTH reaches the runner only through its stdin pipe, never its environment or argv.
          env: (() => {
            const env = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
            delete env.AUTH;
            return env;
          })(),
          windowsHide: true,
          stdio: ["pipe", "ignore", "pipe"],
        },
      );
    } catch {
      schedule();
      return;
    }
    current = child;
    // The runner observes EOF even if the companion crashes or is killed.
    child.stdin?.on("error", () => {});
    if (!validated.ssh) child.stdin?.write(`${validated.auth}\n`);
    if (child.stderr) {
      child.stderr.on("error", () => {});
      createInterface({ input: child.stderr, crlfDelay: Infinity }).on("line", (line) => {
        const entry = tunnelLogLine(line, { secrets, directory });
        if (entry) log(entry);
      });
    }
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
