import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildCodexProcessEnv,
  disableCodexConfigSections,
  hydrateCodexProviderCredentialEnvironment,
  linkOrCopyCodexOverlayEntry,
  mergeShellEnvPolicyExclude,
  prioritizeCodexOverlayEntries,
  writeCodexOverlayConfigAtomically,
  prepareCodexAuthTracking,
} from "./codexProcessEnv";
import { resolveActiveCodexHomeWritePath } from "./codexHomePaths";
import { isProviderCredentialKey } from "./providerChildEnvironment.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function fixture(config = "") {
  const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-env-"));
  roots.push(root);
  const homePath = path.join(root, ".codex");
  mkdirSync(homePath);
  writeFileSync(path.join(homePath, "config.toml"), config);
  return { root, homePath, env: { SYNARA_HOME: path.join(root, ".synara"), CODEX_HOME: homePath } };
}

describe("buildCodexProcessEnv", () => {
  it.each(["win32", "darwin"] as const)(
    "keeps account-only logins separate from the ambient home on %s",
    async (platform) => {
      const f = fixture();
      writeFileSync(path.join(f.homePath, "auth.json"), "default-login");
      const personal = { env: f.env, accountId: "codex_personal", platform };
      const work = { env: f.env, accountId: "codex_work", platform };
      const personalEnv = await buildCodexProcessEnv(personal);
      const workEnv = await buildCodexProcessEnv(work);
      expect(personalEnv.CODEX_HOME).toBe(resolveActiveCodexHomeWritePath(personal));
      expect(personalEnv.CODEX_HOME).toBe(
        path.dirname(prepareCodexAuthTracking(personal).authoritativeAuthFilePath),
      );
      expect(personalEnv.CODEX_HOME).not.toBe(f.homePath);
      expect(personalEnv.CODEX_HOME).not.toBe(workEnv.CODEX_HOME);
      expect(personalEnv.CODEX_SQLITE_HOME).toBe(personalEnv.CODEX_HOME);
      expect(readFileSync(path.join(f.homePath, "auth.json"), "utf8")).toBe("default-login");
    },
  );

  it("preserves dedicated and shadow home precedence for selected accounts", async () => {
    const f = fixture();
    const dedicated = path.join(f.root, "dedicated");
    const shadow = path.join(f.root, "shadow");
    const input = { env: f.env, homePath: dedicated, accountId: "personal" };
    expect((await buildCodexProcessEnv(input)).CODEX_HOME).toBe(dedicated);
    expect((await buildCodexProcessEnv({ ...input, shadowHomePath: shadow })).CODEX_HOME).toBe(
      shadow,
    );
  });

  it.each(["win32", "darwin"] as const)(
    "uses the native home on %s without copying config, authentication or databases",
    async (platform) => {
      const config = '# user settings\nmodel="user-choice"\n';
      const f = fixture(config);
      writeFileSync(path.join(f.homePath, "auth.json"), "native-auth");
      writeFileSync(path.join(f.homePath, "state_5.sqlite"), "utf8");
      const env = await buildCodexProcessEnv({ env: f.env, platform });
      expect(env.CODEX_HOME).toBe(f.homePath);
      expect(env.CODEX_SQLITE_HOME).toBe(f.homePath);
      expect(readFileSync(path.join(f.homePath, "config.toml"), "utf8")).toBe(config);
      expect(readFileSync(path.join(f.homePath, "auth.json"), "utf8")).toBe("native-auth");
      expect(readFileSync(path.join(f.homePath, "state_5.sqlite"), "utf8")).toBe("utf8");
      expect(existsSync(f.env.SYNARA_HOME)).toBe(false);
    },
  );

  it("honors an explicit home and SQLite location", async () => {
    const f = fixture();
    const selected = path.join(f.root, "selected-home");
    const env = await buildCodexProcessEnv({
      env: { ...f.env, CODEX_SQLITE_HOME: "explicit-sqlite" },
      homePath: selected,
      platform: "win32",
    });
    expect(env.CODEX_HOME).toBe(selected);
    expect(env.CODEX_SQLITE_HOME).toBe("explicit-sqlite");
    expect(existsSync(selected)).toBe(false);
  });

  it("uses login-shell PATH for a custom provider without prioritizing the retired fork", async () => {
    const f = fixture('model_provider="acme"\n[model_providers.acme]\nenv_key="ACME_KEY"\n');
    const env = await buildCodexProcessEnv({
      env: {
        ...f.env,
        SHELL: "/bin/zsh",
        PATH: "/inherited/bin",
        SYNARA_MANAGED_CODEX_BIN_DIR: "/retired/bin",
        SYNARA_LUNA_HOME: "/retired",
      },
      platform: "darwin",
      readEnvironment: () => ({ PATH: "/shell/bin", ACME_KEY: "secret" }),
    });
    expect(env.PATH).toBe("/shell/bin");
    expect(env.ACME_KEY).toBe("secret");
    expect(env.SYNARA_MANAGED_CODEX_BIN_DIR).toBeUndefined();
    expect(env.SYNARA_LUNA_HOME).toBeUndefined();
  });

  it("registers custom provider credential keys and avoids unnecessary shell reads", async () => {
    const f = fixture(
      'model_provider="acme"\n[model_providers.acme]\nenv_key="ACME-LICENSE.INTEGRATION"\n',
    );
    const readEnvironment = vi.fn(() => ({}));
    await buildCodexProcessEnv({
      env: { ...f.env, SHELL: "/bin/zsh", "ACME-LICENSE.INTEGRATION": "already-present" },
      platform: "darwin",
      readEnvironment,
    });
    expect(isProviderCredentialKey("ACME-LICENSE.INTEGRATION")).toBe(true);
    expect(readEnvironment).not.toHaveBeenCalled();
  });
});

describe("hydrateCodexProviderCredentialEnvironment", () => {
  it("hydrates only missing provider credentials without trusting shell PATH", () => {
    const readEnvironment = vi.fn(() => ({
      AZURE_OPENAI_API_KEY: "shell-key",
      PATH: "/untrusted/shell/bin",
    }));
    const hydrated = hydrateCodexProviderCredentialEnvironment({
      env: { PATH: "/trusted/bin" },
      credentialEnvNames: ["AZURE_OPENAI_API_KEY"],
      trustedEnv: { SHELL: "/bin/zsh" },
      platform: "darwin",
      readEnvironment,
    });
    expect(hydrated).toEqual({
      PATH: "/trusted/bin",
      AZURE_OPENAI_API_KEY: "shell-key",
    });
    expect(readEnvironment).toHaveBeenCalledWith("/bin/zsh", ["AZURE_OPENAI_API_KEY"]);
  });

  it("keeps an inherited provider credential and skips shell probing", () => {
    const readEnvironment = vi.fn();
    const hydrated = hydrateCodexProviderCredentialEnvironment({
      env: { AZURE_OPENAI_API_KEY: "inherited-key" },
      credentialEnvNames: ["AZURE_OPENAI_API_KEY"],
      platform: "linux",
      readEnvironment,
    });
    expect(hydrated.AZURE_OPENAI_API_KEY).toBe("inherited-key");
    expect(readEnvironment).not.toHaveBeenCalled();
  });
});

describe("writeCodexOverlayConfigAtomically", () => {
  it("leaves an unchanged private config in place across repeated preparations", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-config-stable-"));
    const targetPath = path.join(root, "config.toml");
    const contents = 'model = "same"\n';
    try {
      await writeCodexOverlayConfigAtomically(targetPath, contents);
      const original = lstatSync(targetPath, { bigint: true });
      for (let attempt = 0; attempt < 3; attempt++) {
        await writeCodexOverlayConfigAtomically(targetPath, contents);
        const current = lstatSync(targetPath, { bigint: true });
        expect(current.ino).toBe(original.ino);
        expect(current.mtimeNs).toBe(original.mtimeNs);
      }
      expect(readFileSync(targetPath, "utf8")).toBe(contents);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the old complete config when publication is interrupted", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-config-publish-"));
    const targetPath = path.join(root, "config.toml");
    writeFileSync(targetPath, 'model = "old"\n', "utf8");
    let temporaryPath: string | undefined;

    try {
      await expect(
        writeCodexOverlayConfigAtomically(targetPath, 'model = "new"\n', {
          beforeRename: (candidatePath) => {
            temporaryPath = candidatePath;
            expect(readFileSync(targetPath, "utf8")).toBe('model = "old"\n');
            expect(readFileSync(candidatePath, "utf8")).toBe('model = "new"\n');
            throw new Error("simulated publication interruption");
          },
        }),
      ).rejects.toThrow("simulated publication interruption");

      expect(readFileSync(targetPath, "utf8")).toBe('model = "old"\n');
      if (!temporaryPath) {
        throw new Error("Expected atomic publication to create a temporary config path.");
      }
      expect(existsSync(temporaryPath)).toBe(false);

      await writeCodexOverlayConfigAtomically(targetPath, 'model = "new"\n');

      expect(readFileSync(targetPath, "utf8")).toBe('model = "new"\n');
      if (process.platform !== "win32") {
        expect(lstatSync(targetPath).mode & 0o777).toBe(0o600);
        chmodSync(targetPath, 0o644);
        await writeCodexOverlayConfigAtomically(targetPath, 'model = "new"\n');
        expect(lstatSync(targetPath).mode & 0o777).toBe(0o600);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(process.platform === "win32" ? ["hardlink"] : ["hardlink", "symlink"])(
    "replaces a config %s even when its contents match",
    async (linkType) => {
      const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-config-link-"));
      const sourcePath = path.join(root, "source.toml");
      const targetPath = path.join(root, "config.toml");
      const contents = 'model = "same"\n';
      try {
        writeFileSync(sourcePath, contents, { mode: 0o600 });
        (linkType === "hardlink" ? linkSync : symlinkSync)(sourcePath, targetPath);
        await writeCodexOverlayConfigAtomically(targetPath, contents);
        expect(lstatSync(targetPath).isSymbolicLink()).toBe(false);
        expect(lstatSync(targetPath).nlink).toBe(1);
        expect(readFileSync(targetPath, "utf8")).toBe(contents);
        expect(readFileSync(sourcePath, "utf8")).toBe(contents);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("preserves both publication and cleanup errors", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "synara-codex-config-cleanup-"));
    const targetPath = path.join(root, "config.toml");
    writeFileSync(targetPath, 'model = "old"\n', "utf8");

    try {
      let thrown: unknown;
      try {
        await writeCodexOverlayConfigAtomically(targetPath, 'model = "new"\n', {
          beforeRename: () => {
            throw new Error("primary publication failure");
          },
          removeTemporaryFile: () => {
            throw new Error("temporary cleanup failure");
          },
        });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toBeInstanceOf(AggregateError);
      const aggregate = thrown as AggregateError;
      expect(aggregate.errors).toHaveLength(2);
      expect(aggregate.errors.map((error) => (error as Error).message)).toEqual([
        "primary publication failure",
        "temporary cleanup failure",
      ]);
      expect(aggregate.cause).toBe(aggregate.errors[0]);
      expect(readFileSync(targetPath, "utf8")).toBe('model = "old"\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("linkOrCopyCodexOverlayEntry", () => {
  it("copies auth.json when symlink creation is unavailable", async () => {
    const symlink = vi.fn(async () => {
      throw new Error("symlinks unavailable");
    });
    const copyFile = vi.fn(async () => undefined);

    await linkOrCopyCodexOverlayEntry(
      {
        entryName: "auth.json",
        sourcePath: "C:\\Users\\test\\.codex\\auth.json",
        targetPath: "C:\\Users\\test\\.synara\\codex-home-overlay\\auth.json",
        type: "file",
      },
      { symlink, copyFile },
    );

    expect(symlink).toHaveBeenCalledWith(
      "C:\\Users\\test\\.codex\\auth.json",
      "C:\\Users\\test\\.synara\\codex-home-overlay\\auth.json",
      "file",
    );
    expect(copyFile).toHaveBeenCalledWith(
      "C:\\Users\\test\\.codex\\auth.json",
      "C:\\Users\\test\\.synara\\codex-home-overlay\\auth.json",
    );
  });

  it("keeps symlink failures visible for other overlay entries", async () => {
    const symlink = vi.fn(async () => {
      throw new Error("symlinks unavailable");
    });

    await expect(
      linkOrCopyCodexOverlayEntry(
        {
          entryName: "sessions",
          sourcePath: "C:\\Users\\test\\.codex\\sessions",
          targetPath: "C:\\Users\\test\\.synara\\codex-home-overlay\\sessions",
          type: "dir",
        },
        { symlink, copyFile: vi.fn(async () => undefined) },
      ),
    ).rejects.toThrow("symlinks unavailable");
  });
});

describe("prioritizeCodexOverlayEntries", () => {
  it("prepares auth.json before entries whose symlinks may fail first", () => {
    expect(prioritizeCodexOverlayEntries(["sessions", "auth.json", "config.toml"])).toEqual([
      "auth.json",
      "sessions",
      "config.toml",
    ]);
  });
});

describe("disableCodexConfigSections", () => {
  const canonicalHeader = '[plugins."computer-use@openai-bundled"]';

  it("rejects an unsupported multiline plugin flag instead of corrupting its TOML", () => {
    const source = `${canonicalHeader}\nenabled = """\ntrue\n"""\n`;
    expect(() => disableCodexConfigSections(source, [canonicalHeader], true)).toThrow(
      /enabled.*boolean/,
    );
  });

  it.each(['"enabled"', "'enabled'"])("disables a quoted %s flag without duplicates", (key) => {
    const source = `${canonicalHeader}\n${key} = true\n`;
    expect(parseToml(disableCodexConfigSections(source, [canonicalHeader], true)).plugins).toEqual({
      "computer-use@openai-bundled": { enabled: false },
    });
  });

  it.each([
    ["literal-quoted", "[plugins.'computer-use@openai-bundled']"],
    ["whitespace-varied", '[ plugins . "computer-use@openai-bundled" ]'],
    ["escaped basic-quoted", String.raw`[plugins."computer-use\u0040openai-bundled"]`],
    ["trailing-comment", "[plugins.'computer-use@openai-bundled'] # keep this comment"],
  ])("disables a semantically equivalent %s table without appending a duplicate", (_, header) => {
    const result = disableCodexConfigSections(
      `${header}\nenabled = true\n\n[plugins.other]\nenabled = true`,
      [canonicalHeader],
      true,
    );

    expect(result).toBe(`${header}\nenabled = false\n\n[plugins.other]\nenabled = true`);
    expect(result.match(/enabled = false/g)).toHaveLength(1);
    expect(result).not.toContain(canonicalHeader);
  });
});

describe("mergeShellEnvPolicyExclude", () => {
  it.each(['"exclude"', "'exclude'", String.raw`"excl\u0075de"`])(
    "merges a quoted %s key without duplicating it",
    (key) => {
      const source = `[shell_environment_policy]\n${key} = ["USER_SECRET"]\n`;
      const merged = mergeShellEnvPolicyExclude(source, "SYNARA_AGENT_GATEWAY_TOKEN");
      expect(parseToml(merged).shell_environment_policy).toEqual({
        exclude: ["SYNARA_AGENT_GATEWAY_TOKEN", "USER_SECRET"],
      });
      expect(mergeShellEnvPolicyExclude(merged, "SYNARA_AGENT_GATEWAY_TOKEN")).toBe(merged);
    },
  );

  it.each(['"""', "'''"])(
    "preserves %s multiline exclusion values and ignores keys in instruction strings",
    (delimiter) => {
      const source = [
        "[shell_environment_policy]",
        `notes = ${delimiter}`,
        'exclude = ["EXAMPLE_ONLY"]',
        delimiter,
        "exclude = [",
        `${delimiter}keep "SYNARA_AGENT_GATEWAY_TOKEN" inside this larger`,
        `pattern${delimiter},`,
        '"USER_SECRET",',
        "]",
      ].join("\n");
      const merged = mergeShellEnvPolicyExclude(source, "SYNARA_AGENT_GATEWAY_TOKEN");
      expect(parseToml(merged).shell_environment_policy).toEqual({
        notes: 'exclude = ["EXAMPLE_ONLY"]\n',
        exclude: [
          "SYNARA_AGENT_GATEWAY_TOKEN",
          'keep "SYNARA_AGENT_GATEWAY_TOKEN" inside this larger\npattern',
          "USER_SECRET",
        ],
      });
      expect(mergeShellEnvPolicyExclude(merged, "SYNARA_AGENT_GATEWAY_TOKEN")).toBe(merged);
    },
  );
});
