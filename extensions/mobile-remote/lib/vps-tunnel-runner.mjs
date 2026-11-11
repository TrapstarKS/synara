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
process.stdin.on("end", stop);
process.stdin.on("error", stop);
process.stdin.resume();
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
process.on("exit", () => {
  if (live()) child.kill("SIGKILL");
});
try {
  child = spawn(binary, args, {
    env: process.env,
    windowsHide: true,
    stdio: "ignore",
  });
  child.on("error", () => {});
  child.once("close", (code) => {
    clearTimeout(timer);
    process.exit(stopping ? 0 : code || 1);
  });
} catch {
  process.exit(1);
}
