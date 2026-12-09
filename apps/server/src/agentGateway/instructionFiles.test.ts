import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ExternalMcpVerifiedClient } from "../externalMcp/Services/ExternalMcpService.ts";
import {
  INSTRUCTION_FILE_MAX_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_MAX_LINES,
  providerHomeRoots,
  readExternalInstructionFile,
  readRootInstructionFile,
} from "./instructionFiles.ts";
import { ToolInputError } from "./toolInput.ts";

let baseDir: string;
let root: string;
let providerHome: string;

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "instruction-files-"));
  root = path.join(baseDir, "project");
  providerHome = path.join(baseDir, "home", ".claude");
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(providerHome, { recursive: true });
});

afterEach(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const read = (name: "AGENTS.md" | "CLAUDE.md" | "MEMORY.md", workspaceRoot = root) =>
  readRootInstructionFile({ workspaceRoot, name, deniedRoots: [providerHome] });

describe("readRootInstructionFile", () => {
  it("reads a root file and returns empty for a missing one", async () => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), "# rules\n");
    await expect(read("AGENTS.md")).resolves.toEqual({
      exists: true,
      content: "# rules\n",
      truncated: false,
    });
    await expect(read("CLAUDE.md")).resolves.toEqual({
      exists: false,
      content: "",
      truncated: false,
    });
  });

  it("refuses a symlink that leaves the project root", async () => {
    const outside = path.join(baseDir, "secret.md");
    fs.writeFileSync(outside, "secret");
    fs.symlinkSync(outside, path.join(root, "CLAUDE.md"));
    await expect(read("CLAUDE.md")).rejects.toBeInstanceOf(ToolInputError);
  });

  it("follows an in-root symlink", async () => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), "shared");
    fs.symlinkSync(path.join(root, "AGENTS.md"), path.join(root, "CLAUDE.md"));
    await expect(read("CLAUDE.md")).resolves.toMatchObject({ content: "shared" });
  });

  it("never reads a provider home, as root or through an in-root link", async () => {
    fs.writeFileSync(path.join(providerHome, "CLAUDE.md"), "provider");
    await expect(read("CLAUDE.md", providerHome)).rejects.toBeInstanceOf(ToolInputError);

    const home = path.dirname(providerHome);
    fs.symlinkSync(path.join(providerHome, "CLAUDE.md"), path.join(home, "CLAUDE.md"));
    await expect(read("CLAUDE.md", home)).rejects.toBeInstanceOf(ToolInputError);
  });

  it("refuses a directory named like an instruction file", async () => {
    fs.mkdirSync(path.join(root, "AGENTS.md"));
    await expect(read("AGENTS.md")).rejects.toBeInstanceOf(ToolInputError);
  });

  it("caps instruction files at 32 KiB with a truncation flag", async () => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), "a".repeat(INSTRUCTION_FILE_MAX_BYTES + 10));
    const result = await read("AGENTS.md");
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(INSTRUCTION_FILE_MAX_BYTES);
  });

  it("drops a multi-byte character split by the byte cap", async () => {
    fs.writeFileSync(
      path.join(root, "AGENTS.md"),
      `${"a".repeat(INSTRUCTION_FILE_MAX_BYTES - 1)}é tail`,
    );
    const result = await read("AGENTS.md");
    expect(result.truncated).toBe(true);
    expect(result.content).toBe("a".repeat(INSTRUCTION_FILE_MAX_BYTES - 1));
  });

  it("caps MEMORY.md at 200 lines and 25 KiB", async () => {
    const lines = Array.from({ length: MEMORY_FILE_MAX_LINES + 5 }, (_, i) => `line ${i}`);
    fs.writeFileSync(path.join(root, "MEMORY.md"), lines.join("\n"));
    const byLines = await read("MEMORY.md");
    expect(byLines.truncated).toBe(true);
    expect(byLines.content.split("\n")).toHaveLength(MEMORY_FILE_MAX_LINES);

    fs.writeFileSync(path.join(root, "MEMORY.md"), "m".repeat(MEMORY_FILE_MAX_BYTES + 1));
    const byBytes = await read("MEMORY.md");
    expect(byBytes.truncated).toBe(true);
    expect(byBytes.content).toHaveLength(MEMORY_FILE_MAX_BYTES);

    fs.writeFileSync(path.join(root, "MEMORY.md"), "short\n");
    await expect(read("MEMORY.md")).resolves.toMatchObject({ truncated: false });
  });
});

describe("providerHomeRoots", () => {
  it("covers ~/.claude, ~/.codex, env overrides and Synara provider-homes", () => {
    expect(
      providerHomeRoots({
        stateDir: "/state",
        homeDir: "/home/u",
        env: { CODEX_HOME: "/x/codex", CLAUDE_CONFIG_DIR: " " },
      }),
    ).toEqual(["/home/u/.claude", "/home/u/.codex", "/x/codex", "/state/provider-homes"]);
  });
});

describe("readExternalInstructionFile", () => {
  const client = {
    allowedProjectIds: new Set(["project-granted"]),
  } as unknown as ExternalMcpVerifiedClient;
  const deps = () => ({
    externalMcp: {
      assertProject: (c: ExternalMcpVerifiedClient, projectId: string) =>
        c.allowedProjectIds.has(projectId)
          ? Effect.void
          : Effect.fail(new Error(projectId) as never),
    },
    snapshotQuery: {
      getProjectShellById: () => Effect.succeed(Option.some({ workspaceRoot: root } as never)),
    },
    deniedRoots: [providerHome],
  });

  it("returns untrusted content without any disk path", async () => {
    fs.writeFileSync(path.join(root, "AGENTS.md"), "rules");
    const result = await Effect.runPromise(
      readExternalInstructionFile(deps(), client, {
        projectId: "project-granted",
        name: "AGENTS.md",
      }),
    );
    expect(result).toEqual({
      untrusted: true,
      projectId: "project-granted",
      name: "AGENTS.md",
      exists: true,
      content: "rules",
      truncated: false,
    });
    expect(JSON.stringify(result)).not.toContain(baseDir);
  });

  it("rejects an ungranted project and a name outside the allowlist", async () => {
    const fail = (args: Record<string, unknown>) =>
      Effect.runPromise(Effect.flip(readExternalInstructionFile(deps(), client, args)));
    expect(await fail({ projectId: "project-other", name: "AGENTS.md" })).toBeInstanceOf(
      ToolInputError,
    );
    expect(await fail({ projectId: "project-granted", name: "../AGENTS.md" })).toBeInstanceOf(
      ToolInputError,
    );
  });
});
