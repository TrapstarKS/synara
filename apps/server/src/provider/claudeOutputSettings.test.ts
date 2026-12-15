import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { CLAUDE_INLINE_OUTPUT_CHARS, claudeOutputSettings } from "./claudeOutputSettings.ts";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "claude-output-settings-"));
  directories.push(root);
  const home = path.join(root, "account");
  const cwd = path.join(root, "project", "nested");
  await mkdir(cwd, { recursive: true });
  return { root, home, cwd, env: { HOME: home } };
}

describe("claudeOutputSettings", () => {
  it("precomputes independently of the output preview limit", async () => {
    const input = await fixture();
    expect(
      await claudeOutputSettings({
        ...input,
        env: { ...input.env, BASH_MAX_OUTPUT_LENGTH: "9000" },
        backgroundCompactionEnabled: true,
      }),
    ).toEqual({ precomputeCompactionEnabled: true });
  });

  it.each([{ precomputeCompactionEnabled: false }, { autoCompactEnabled: false }])(
    "respects Claude's local compaction choice %j without changing previews",
    async (settings) => {
      const input = await fixture();
      await mkdir(path.join(input.cwd, ".claude"), { recursive: true });
      await writeFile(
        path.join(input.cwd, ".claude", "settings.local.json"),
        JSON.stringify(settings),
      );
      expect(await claudeOutputSettings({ ...input, backgroundCompactionEnabled: true })).toEqual({
        bashOutputMaxChars: CLAUDE_INLINE_OUTPUT_CHARS,
      });
    },
  );

  it("uses a native file-backed preview when no explicit cap exists", async () => {
    const input = await fixture();
    expect(await claudeOutputSettings(input)).toEqual({
      bashOutputMaxChars: CLAUDE_INLINE_OUTPUT_CHARS,
    });
  });

  it.each(["account", "project", "local", "parent", "custom-config"])(
    "leaves an explicit %s setting to Claude's own precedence",
    async (source) => {
      const input = await fixture();
      const config = path.join(input.root, "selected-config");
      const file =
        source === "account"
          ? path.join(input.home, ".claude", "settings.json")
          : source === "project"
            ? path.join(input.cwd, ".claude", "settings.json")
            : source === "local"
              ? path.join(input.cwd, ".claude", "settings.local.json")
              : source === "parent"
                ? path.join(path.dirname(input.cwd), ".claude", "settings.json")
                : path.join(config, "settings.json");
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, JSON.stringify({ bashOutputMaxChars: 28_000 }));
      expect(
        await claudeOutputSettings({
          ...input,
          env: {
            ...input.env,
            ...(source === "custom-config" ? { CLAUDE_CONFIG_DIR: config } : {}),
          },
        }),
      ).toEqual({});
    },
  );

  it("does not inherit another account's config", async () => {
    const input = await fixture();
    await mkdir(path.join(input.home, ".claude"), { recursive: true });
    await writeFile(
      path.join(input.home, ".claude", "settings.json"),
      '{"bashOutputMaxChars":28000}',
    );
    expect(
      await claudeOutputSettings({
        ...input,
        env: { ...input.env, CLAUDE_CONFIG_DIR: path.join(input.root, "other-account") },
      }),
    ).toEqual({ bashOutputMaxChars: CLAUDE_INLINE_OUTPUT_CHARS });
  });

  it("does not treat a local-settings file in an account config directory as user settings", async () => {
    const input = await fixture();
    const config = path.join(input.root, "selected-config");
    await mkdir(config, { recursive: true });
    await writeFile(path.join(config, "settings.local.json"), '{"bashOutputMaxChars":28000}');
    expect(
      await claudeOutputSettings({ ...input, env: { ...input.env, CLAUDE_CONFIG_DIR: config } }),
    ).toEqual({ bashOutputMaxChars: CLAUDE_INLINE_OUTPUT_CHARS });
  });

  it("preserves an explicit environment setting", async () => {
    const input = await fixture();
    expect(
      await claudeOutputSettings({
        ...input,
        env: { ...input.env, BASH_MAX_OUTPUT_LENGTH: "9000" },
      }),
    ).toEqual({});
  });

  it("preserves an environment setting loaded from Claude's configuration", async () => {
    const input = await fixture();
    await mkdir(path.join(input.cwd, ".claude"), { recursive: true });
    await writeFile(
      path.join(input.cwd, ".claude", "settings.json"),
      JSON.stringify({ env: { BASH_MAX_OUTPUT_LENGTH: "9000" } }),
    );
    expect(await claudeOutputSettings(input)).toEqual({});
  });

  it("does not override unreadable configuration or make startup fail", async () => {
    const input = await fixture();
    await mkdir(path.join(input.home, ".claude"), { recursive: true });
    await writeFile(path.join(input.home, ".claude", "settings.json"), "{invalid json");
    expect(await claudeOutputSettings(input)).toEqual({});
  });
});
