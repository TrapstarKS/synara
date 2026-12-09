import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { Effect, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ExternalMcpVerifiedClient } from "../externalMcp/Services/ExternalMcpService.ts";
import {
  DOC_DIRECTORY_MAX_ENTRIES,
  DOC_FILE_MAX_BYTES,
  type DocPathBinding,
  INSTRUCTION_FILE_MAX_BYTES,
  MEMORY_FILE_MAX_BYTES,
  MEMORY_FILE_MAX_LINES,
  matchBindingDocPath,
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

describe("readExternalInstructionFile with binding docPaths (BOT-102)", () => {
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
  const bindings = [
    { projectId: "project-granted", docPaths: ["PROJECT_NOTES_2.luau", "UpdateLogs/"] },
    { projectId: "project-other", docPaths: ["secrets.md"] },
  ] as unknown as ReadonlyArray<DocPathBinding>;
  const readPath = (docPath: string, withBindings = bindings) =>
    Effect.runPromise(
      readExternalInstructionFile(
        deps(),
        client,
        { projectId: "project-granted", path: docPath },
        withBindings,
      ),
    );
  const failPath = (docPath: string, withBindings = bindings) =>
    Effect.runPromise(
      Effect.flip(
        readExternalInstructionFile(
          deps(),
          client,
          { projectId: "project-granted", path: docPath },
          withBindings,
        ),
      ),
    );

  it("reads an exact allowlisted file and a file under an allowlisted directory", async () => {
    fs.writeFileSync(path.join(root, "PROJECT_NOTES_2.luau"), "-- notes");
    fs.mkdirSync(path.join(root, "UpdateLogs"));
    fs.writeFileSync(path.join(root, "UpdateLogs", "v1.md"), "log");
    await expect(readPath("PROJECT_NOTES_2.luau")).resolves.toEqual({
      untrusted: true,
      projectId: "project-granted",
      path: "PROJECT_NOTES_2.luau",
      kind: "file",
      exists: true,
      content: "-- notes",
      truncated: false,
    });
    const nested = await readPath("UpdateLogs/v1.md");
    expect(nested).toMatchObject({ untrusted: true, kind: "file", content: "log" });
    expect(JSON.stringify(nested)).not.toContain(baseDir);
    await expect(readPath("UpdateLogs/missing.md")).resolves.toMatchObject({
      kind: "file",
      exists: false,
      content: "",
    });
  });

  it("refuses a path outside the allowlist, another project's entry and an unbound caller", async () => {
    fs.writeFileSync(path.join(root, "secrets.md"), "s");
    fs.writeFileSync(path.join(root, "UpdateLogsX.md"), "x");
    for (const docPath of [
      "secrets.md",
      "UpdateLogsX.md",
      "UpdateLogs/../secrets.md",
      "/etc/passwd",
      "~/notes.md",
    ]) {
      const error = await failPath(docPath);
      expect(error, docPath).toBeInstanceOf(ToolInputError);
      expect(error.message, docPath).toContain("docPaths");
    }
    expect(await failPath("PROJECT_NOTES_2.luau", [])).toBeInstanceOf(ToolInputError);
    const both = await Effect.runPromise(
      Effect.flip(
        readExternalInstructionFile(
          deps(),
          client,
          { projectId: "project-granted", name: "AGENTS.md", path: "PROJECT_NOTES_2.luau" },
          bindings,
        ),
      ),
    );
    expect(both).toBeInstanceOf(ToolInputError);
  });

  it("refuses a symlink that leaves the root or the allowlisted directory", async () => {
    fs.writeFileSync(path.join(baseDir, "outside.md"), "outside");
    fs.symlinkSync(path.join(baseDir, "outside.md"), path.join(root, "PROJECT_NOTES_2.luau"));
    expect(await failPath("PROJECT_NOTES_2.luau")).toBeInstanceOf(ToolInputError);

    fs.mkdirSync(path.join(root, "UpdateLogs"));
    fs.writeFileSync(path.join(root, ".env"), "TOKEN=fake");
    fs.symlinkSync(path.join(root, ".env"), path.join(root, "UpdateLogs", "env.md"));
    expect(await failPath("UpdateLogs/env.md")).toBeInstanceOf(ToolInputError);
  });

  it("never reads a provider home reached through an allowlisted link", async () => {
    fs.writeFileSync(path.join(providerHome, "CLAUDE.md"), "provider");
    fs.symlinkSync(providerHome, path.join(root, "UpdateLogs"));
    expect(await failPath("UpdateLogs/CLAUDE.md")).toBeInstanceOf(ToolInputError);
  });

  it("caps files at 64 KiB with a truncation flag", async () => {
    fs.writeFileSync(path.join(root, "PROJECT_NOTES_2.luau"), "n".repeat(DOC_FILE_MAX_BYTES + 3));
    const result = await readPath("PROJECT_NOTES_2.luau");
    expect(result).toMatchObject({ kind: "file", truncated: true });
    expect("content" in result && result.content).toHaveLength(DOC_FILE_MAX_BYTES);
  });

  it("lists a directory with names and sizes, at most 50 entries, without recursion", async () => {
    const logs = path.join(root, "UpdateLogs");
    fs.mkdirSync(path.join(logs, "nested"), { recursive: true });
    fs.writeFileSync(path.join(logs, "nested", "deep.md"), "deep");
    for (let index = 0; index < DOC_DIRECTORY_MAX_ENTRIES + 5; index += 1) {
      fs.writeFileSync(
        path.join(logs, `log-${String(index).padStart(3, "0")}.md`),
        "x".repeat(index),
      );
    }
    const result = await readPath("UpdateLogs");
    if (!("entries" in result)) throw new Error("expected a directory listing");
    expect(result.kind).toBe("directory");
    expect(result.truncated).toBe(true);
    expect(result.entries).toHaveLength(DOC_DIRECTORY_MAX_ENTRIES);
    expect(result.entries[0]).toEqual({ name: "log-000.md", kind: "file", size: 0 });
    expect(result.entries[3]).toEqual({ name: "log-003.md", kind: "file", size: 3 });
    expect(JSON.stringify(result)).not.toContain("deep.md");

    fs.rmSync(logs, { recursive: true });
    fs.mkdirSync(path.join(logs, "nested"), { recursive: true });
    fs.writeFileSync(path.join(logs, "a.md"), "ab");
    await expect(readPath("UpdateLogs/")).resolves.toMatchObject({
      kind: "directory",
      truncated: false,
      entries: [
        { name: "a.md", kind: "file", size: 2 },
        { name: "nested", kind: "directory" },
      ],
    });
  });
});

describe("matchBindingDocPath", () => {
  const bindings = [
    { projectId: "p1", docPaths: ["docs", "docs/private/notes.md", "./Notes\\Today.md"] },
  ] as unknown as ReadonlyArray<DocPathBinding>;

  it("matches exact entries and directory prefixes, preferring the narrowest", () => {
    expect(matchBindingDocPath(bindings, "p1", "docs")).toBe("docs");
    expect(matchBindingDocPath(bindings, "p1", "docs/a/b.md")).toBe("docs");
    expect(matchBindingDocPath(bindings, "p1", "docs/private/notes.md")).toBe(
      "docs/private/notes.md",
    );
    expect(matchBindingDocPath(bindings, "p1", "Notes/Today.md")).toBe("Notes/Today.md");
  });

  it("rejects siblings, traversal, absolute paths and other projects", () => {
    expect(matchBindingDocPath(bindings, "p1", "docsX/a.md")).toBeNull();
    expect(matchBindingDocPath(bindings, "p1", "docs/../secret.md")).toBeNull();
    expect(matchBindingDocPath(bindings, "p1", "/docs/a.md")).toBeNull();
    expect(matchBindingDocPath(bindings, "p2", "docs/a.md")).toBeNull();
  });
});
