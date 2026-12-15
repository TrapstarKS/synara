import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { allowsClaudeCompactionCopy } from "./claudeCompactionSettings.ts";

it("respects Claude account and project compaction preferences, including unreadable settings", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "claude-compaction-"));
  try {
    const env = { CLAUDE_CONFIG_DIR: home };
    const cwd = path.join(home, "project", "nested");
    const localDir = path.join(home, "project", ".claude");
    await mkdir(localDir, { recursive: true });
    expect(await allowsClaudeCompactionCopy(cwd, env)).toBe(true);
    const account = path.join(home, "settings.json");
    await writeFile(account, '{"precomputeCompactionEnabled":false}');
    expect(await allowsClaudeCompactionCopy(cwd, env)).toBe(false);
    await writeFile(account, "{}");
    const local = path.join(localDir, "settings.local.json");
    await writeFile(local, '{"autoCompactEnabled":false}');
    expect(await allowsClaudeCompactionCopy(cwd, env)).toBe(false);
    await writeFile(local, "{");
    expect(await allowsClaudeCompactionCopy(cwd, env)).toBe(false);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
