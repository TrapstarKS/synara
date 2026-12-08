import { spawn, spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

const command = process.argv.slice(2);
const ssh = command[0] === "--ssh";
const [binary, ...args] = ssh ? command.slice(1) : command;
if (!binary || !isAbsolute(binary)) process.exit(1);
const version = spawnSync(binary, [ssh ? "-V" : "--version"], {
  encoding: "utf8",
  timeout: 10_000,
  maxBuffer: 4096,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
const validVersion = ssh
  ? /^OpenSSH(?:_for_Windows)?_\d+\.\d+(?:p\d+)?(?:[,\s]|$)/.test(
      `${version.stdout}${version.stderr}`.trim(),
    )
  : /^v?1\.12\.0$/.test(version.stdout.trim());
if (version.error || version.status !== 0 || !validVersion) process.exit(1);

let child;
let timer;
let stopping = false;
const live = () => child && child.exitCode === null && child.signalCode === null;
function stop() {
  if (stopping) return;
  stopping = true;
  if (!live()) return process.exit(0);
  child.kill("SIGTERM");
  timer = setTimeout(() => {
    if (live()) child.kill("SIGKILL");
  }, 2_000);
}
// Chisel 1.12 has no client auth-file flag, so the supervisor sends AUTH as the first stdin line
// and only the Chisel child receives it in its environment.
let pending = ssh ? undefined : "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  if (pending === undefined) return;
  pending += chunk;
  const end = pending.indexOf("\n");
  if (end < 0) {
    if (pending.length > 1024) process.exit(1);
    return;
  }
  const auth = pending.slice(0, end);
  pending = undefined;
  if (!auth) process.exit(1);
  launch({ ...process.env, AUTH: auth });
});
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", () => {
  if (live()) child.kill("SIGKILL");
});
function launch(env) {
  if (stopping) return;
  try {
    // stderr goes to the supervisor, which filters it into the companion log.
    child = spawn(binary, args, {
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.on("error", () => {});
    child.once("close", (code) => {
      clearTimeout(timer);
      process.exit(stopping ? 0 : code || 1);
    });
  } catch {
    process.exit(1);
  }
}
if (ssh) launch(process.env);
