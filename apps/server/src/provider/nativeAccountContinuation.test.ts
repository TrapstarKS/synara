import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { ProviderStartOptions } from "@synara/contracts";

import { resolveActiveCodexHomeWritePath } from "../codexHomePaths.ts";
import { claudeProjectKey } from "./claudeSeedSession.ts";
import {
  transferNativeAccountContinuation,
  type NativeAccountContinuationInput,
} from "./nativeAccountContinuation.ts";

const ID = "11111111-1111-4111-8111-111111111111";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function fixture(provider: "codex" | "claudeAgent") {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "native-account-")));
  roots.push(root);
  const sourceHome = path.join(root, "source");
  const targetHome = path.join(root, "target");
  const workspace = path.join(root, "workspace");
  await Promise.all([sourceHome, targetHome, workspace].map((dir) => fs.mkdir(dir)));
  const options = (home: string): ProviderStartOptions =>
    provider === "codex"
      ? { codex: { homePath: home } }
      : { claudeAgent: { environment: { CLAUDE_CONFIG_DIR: home } } };
  const relative =
    provider === "codex"
      ? path.join("sessions", "2026", "11", "12", `rollout-2026-11-12T10-00-00-${ID}.jsonl`)
      : path.join("projects", claudeProjectKey(workspace), `${ID}.jsonl`);
  const sourceFile = path.join(sourceHome, relative);
  const targetFile = path.join(targetHome, relative);
  await fs.mkdir(path.dirname(sourceFile), { recursive: true });
  const content = `${JSON.stringify({ sessionId: ID, type: "user", content: "first prompt" })}\n`;
  await fs.writeFile(sourceFile, content);
  const input: NativeAccountContinuationInput = {
    provider,
    resumeCursor: provider === "codex" ? { threadId: ID } : { resume: ID },
    source: { providerInstanceId: provider, providerOptions: options(sourceHome) },
    target: { providerInstanceId: `${provider}-work`, providerOptions: options(targetHome) },
    cwd: workspace,
    homeDir: root,
    stateDir: path.join(root, "state"),
  };
  return { root, sourceHome, targetHome, sourceFile, targetFile, content, input };
}

describe("native account continuation", () => {
  it.each(["codex", "claudeAgent"] as const)(
    "preserves native %s history through account roundtrips without credentials",
    async (provider) => {
      const data = await fixture(provider);
      await fs.writeFile(path.join(data.sourceHome, "auth.json"), "source secret");
      await fs.writeFile(path.join(data.targetHome, "auth.json"), "target secret");
      await fs.writeFile(path.join(data.sourceHome, "settings.json"), "private settings");
      await transferNativeAccountContinuation(data.input);
      expect(await fs.readFile(data.targetFile, "utf8")).toBe(data.content);
      const next = `${data.content}${JSON.stringify({ type: "assistant", content: "second reply" })}\n`;
      await fs.writeFile(data.targetFile, next);
      await transferNativeAccountContinuation({
        ...data.input,
        source: data.input.target,
        target: data.input.source,
      });
      expect(await fs.readFile(data.sourceFile, "utf8")).toBe(next);
      expect(await fs.readFile(data.targetFile, "utf8")).toBe(next);
      expect(await fs.readFile(path.join(data.sourceHome, "auth.json"), "utf8")).toBe(
        "source secret",
      );
      expect(await fs.readFile(path.join(data.targetHome, "auth.json"), "utf8")).toBe(
        "target secret",
      );
      await expect(fs.stat(path.join(data.targetHome, "settings.json"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await transferNativeAccountContinuation(data.input);
      expect(await fs.readFile(data.targetFile, "utf8")).toBe(next);
    },
  );

  it.each(["codex", "claudeAgent"] as const)(
    "rejects divergent and newer %s history without replacing it",
    async (provider) => {
      const data = await fixture(provider);
      await fs.mkdir(path.dirname(data.targetFile), { recursive: true });
      await fs.writeFile(data.targetFile, "different history\n");
      await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow(
        "different version",
      );
      expect(await fs.readFile(data.targetFile, "utf8")).toBe("different history\n");
      await fs.writeFile(data.targetFile, `${data.content}newer turn\n`);
      await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow(
        "different version",
      );
      expect(await fs.readFile(data.targetFile, "utf8")).toBe(`${data.content}newer turn\n`);
    },
  );

  it("copies Claude tool outputs and subagent history only for the current session", async () => {
    const data = await fixture("claudeAgent");
    const sourceAux = path.join(path.dirname(data.sourceFile), ID);
    await fs.mkdir(path.join(sourceAux, "subagents"), { recursive: true });
    await fs.mkdir(path.join(sourceAux, "tool-results"));
    await fs.writeFile(path.join(sourceAux, "subagents", "agent-abc.jsonl"), "subagent history\n");
    await fs.writeFile(path.join(sourceAux, "tool-results", "result.txt"), "tool output");
    await fs.writeFile(
      path.join(path.dirname(data.sourceFile), "other-session.jsonl"),
      "unrelated history",
    );
    await transferNativeAccountContinuation(data.input);
    const targetAux = path.join(path.dirname(data.targetFile), ID);
    expect(await fs.readFile(path.join(targetAux, "subagents", "agent-abc.jsonl"), "utf8")).toBe(
      "subagent history\n",
    );
    expect(await fs.readFile(path.join(targetAux, "tool-results", "result.txt"), "utf8")).toBe(
      "tool output",
    );
    await expect(
      fs.stat(path.join(path.dirname(data.targetFile), "other-session.jsonl")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("resolves Codex account overlays using the actual write home", async () => {
    const data = await fixture("codex");
    const environment = { CODEX_HOME: data.sourceHome, SYNARA_HOME: path.join(data.root, "state") };
    const options = { accountId: "work", environment };
    const overlay = resolveActiveCodexHomeWritePath({
      env: { ...process.env, ...environment },
      accountId: "work",
    });
    await transferNativeAccountContinuation({
      ...data.input,
      target: { providerInstanceId: "codex-work", providerOptions: { codex: options } },
    });
    expect(
      await fs.readFile(
        path.join(overlay, path.relative(data.sourceHome, data.sourceFile)),
        "utf8",
      ),
    ).toBe(data.content);
  });

  it("rejects a target transcript symlink without modifying its destination", async () => {
    const data = await fixture("codex");
    const outside = path.join(data.root, "outside");
    await fs.writeFile(outside, data.content);
    await fs.mkdir(path.dirname(data.targetFile), { recursive: true });
    await fs.symlink(outside, data.targetFile);
    await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow("regular file");
    expect(await fs.readFile(outside, "utf8")).toBe(data.content);
  });

  it("rejects a target project-directory symlink without writing outside its home", async () => {
    const data = await fixture("claudeAgent");
    const outside = path.join(data.root, "outside");
    await fs.mkdir(outside);
    await fs.mkdir(path.join(data.targetHome, "projects"));
    await fs.symlink(outside, path.dirname(data.targetFile), "dir");
    await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow("unsafe directory");
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it("rejects source auxiliary symlinks before publishing Claude's main transcript", async () => {
    const data = await fixture("claudeAgent");
    const sourceAux = path.join(path.dirname(data.sourceFile), ID);
    await fs.mkdir(sourceAux);
    await fs.symlink(path.join(data.sourceHome, "settings.json"), path.join(sourceAux, "settings"));
    await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow("unsafe");
    await expect(fs.stat(data.targetFile)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("requires a valid native ID and existing native history", async () => {
    const data = await fixture("claudeAgent");
    await expect(
      transferNativeAccountContinuation({ ...data.input, resumeCursor: { resume: "../escape" } }),
    ).rejects.toThrow("invalid");
    await fs.unlink(data.sourceFile);
    await expect(transferNativeAccountContinuation(data.input)).rejects.toThrow(
      "could not be found",
    );
  });
});
