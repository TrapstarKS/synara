import { readFile } from "node:fs/promises";
import path from "node:path";
import { claudeConfigDirForEnvironment } from "./claudeSessionStore.ts";

/** Respect explicit account and workspace preferences before requesting a paid summary. */
export async function allowsClaudeCompactionCopy(
  cwd: string | undefined,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const files = new Set([path.join(claudeConfigDirForEnvironment(env), "settings.json")]);
  let directory = path.resolve(cwd ?? process.cwd());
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
      if (!settings || typeof settings !== "object" || Array.isArray(settings)) return false;
      if (
        // The copy does not load project plugins or hooks. A profile that
        // supplies its own API route or credentials must never fall back to
        // the ambient endpoint in that restricted process.
        Object.hasOwn(settings, "apiKeyHelper") ||
        ("env" in settings &&
          settings.env &&
          typeof settings.env === "object" &&
          Object.keys(settings.env).some((key) =>
            /^(ANTHROPIC_|CLAUDE_CODE_USE_|AWS_|GOOGLE_|HTTPS?_PROXY)/i.test(key),
          )) ||
        Object.hasOwn(settings, "precomputeCompactionEnabled") ||
        ("autoCompactEnabled" in settings && settings.autoCompactEnabled === false)
      )
        return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") return false;
    }
  }
  return true;
}
