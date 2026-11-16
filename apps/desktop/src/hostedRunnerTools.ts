import { randomUUID } from "node:crypto";
import * as FS from "node:fs/promises";
import * as OS from "node:os";
import * as Path from "node:path";

const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

export function hostedRunnerAccountEnvironment(
  environment: NodeJS.ProcessEnv,
  source: NodeJS.ProcessEnv,
  nativeHome: string,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  const sourceValue = (name: string) =>
    (platform === "win32"
      ? Object.entries(source).find(([key]) => key.toUpperCase() === name)?.[1]
      : source[name]
    )?.trim();
  const configKeys = ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR"];
  // The isolated profile's AppData folders are never created; only Windows gets native ones back.
  const restoredKeys = new Set(["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", ...configKeys]);
  for (const key of Object.keys(result)) {
    if (restoredKeys.has(platform === "win32" ? key.toUpperCase() : key)) delete result[key];
  }
  result.HOME = nativeHome;
  result.USERPROFILE = nativeHome;
  if (platform === "win32") {
    result.APPDATA = sourceValue("APPDATA") || Path.win32.join(nativeHome, "AppData", "Roaming");
    result.LOCALAPPDATA =
      sourceValue("LOCALAPPDATA") || Path.win32.join(nativeHome, "AppData", "Local");
  }
  for (const key of configKeys) {
    const value = sourceValue(key);
    if (value) result[key] = value;
  }
  return result;
}

export function hostedRunnerXcrunScript(nativeHome: string): string {
  return [
    "#!/bin/sh",
    'if [ "$1" = xcodebuild ]; then',
    `  HOME=${quote(nativeHome)}`,
    "  export HOME",
    "fi",
    'exec /usr/bin/xcrun "$@"',
    "",
  ].join("\n");
}

async function writeOwnedFile(directory: string, name: string, content: string, mode: number) {
  await FS.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await FS.lstat(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw new Error("Unsafe workspace tool directory.");
  const temporary = Path.join(directory, `.${name}.${randomUUID()}.tmp`);
  try {
    await FS.writeFile(temporary, content, { flag: "wx", mode });
    await FS.rename(temporary, Path.join(directory, name));
  } finally {
    await FS.rm(temporary, { force: true });
  }
}

/** Keep the Xcode wrapper ahead of system tools after login-shell PATH hydration. */
export async function prepareHostedRunnerTools(
  home: string,
  environment: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<NodeJS.ProcessEnv> {
  if (platform !== "darwin") return environment;
  const nativeHome = OS.userInfo().homedir;
  const tools = Path.join(home, "tool-bin");
  const shellProfile = Path.join(home, "shell-profile");
  await writeOwnedFile(tools, "xcrun", hostedRunnerXcrunScript(nativeHome), 0o700);
  // macOS path_helper reorders the inherited PATH; this runs after the system's zprofile.
  await writeOwnedFile(shellProfile, ".zprofile", `export PATH=${quote(tools)}:"$PATH"\n`, 0o600);
  return {
    ...environment,
    PATH: [tools, environment.PATH].filter(Boolean).join(Path.delimiter),
    ZDOTDIR: shellProfile,
  };
}
