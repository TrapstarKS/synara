import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import type { Settings } from "@anthropic-ai/claude-agent-sdk";

export const CLAUDE_INLINE_OUTPUT_CHARS = 12_000;

/** Apply a smaller native preview only when the user has not configured one. */
export async function claudeOutputSettings(input: {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
}): Promise<Pick<Settings, "bashOutputMaxChars">> {
  if (input.env.BASH_MAX_OUTPUT_LENGTH !== undefined) return {};
  const cwd = path.resolve(input.cwd ?? process.cwd());
  const configDir = path.resolve(
    cwd,
    input.env.CLAUDE_CONFIG_DIR ||
      path.join(input.env.HOME || input.env.USERPROFILE || homedir(), ".claude"),
  );
  const files = new Set([path.join(configDir, "settings.json")]);
  // Conservatively respect a setting anywhere above the workspace, including
  // a parent checkout. Claude still owns precedence and managed policy.
  let directory = cwd;
  for (;;) {
    files.add(path.join(directory, ".claude", "settings.json"));
    files.add(path.join(directory, ".claude", "settings.local.json"));
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  for (const file of files) {
    try {
      const settings: unknown = JSON.parse(await readFile(file, "utf8"));
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return {};
      if (Object.hasOwn(settings, "bashOutputMaxChars")) return {};
      const environment = (settings as Record<string, unknown>).env;
      if (
        environment &&
        typeof environment === "object" &&
        Object.hasOwn(environment, "BASH_MAX_OUTPUT_LENGTH")
      )
        return {};
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Never override an explicit preference hidden by an unreadable file.
      if (code !== "ENOENT" && code !== "ENOTDIR") return {};
    }
  }
  return { bashOutputMaxChars: CLAUDE_INLINE_OUTPUT_CHARS };
}
