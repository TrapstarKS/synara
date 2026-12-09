import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import {
  ExternalInstructionFileInput,
  type ExternalInstructionFileName,
  type ExternalMcpBotBinding,
  type ProjectId,
} from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

import { isSafeBindingDocPath } from "../externalMcp/Layers/ExternalMcpService.ts";
import { resolveExternalProjectId } from "../externalMcp/projectGrant.ts";
import type {
  ExternalMcpServiceShape,
  ExternalMcpVerifiedClient,
} from "../externalMcp/Services/ExternalMcpService.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { isContainedPath } from "../workspace/realPathContainment.ts";
import { ToolInputError } from "./toolInput.ts";

export const INSTRUCTION_FILE_MAX_BYTES = 32 * 1024;
export const MEMORY_FILE_MAX_BYTES = 25 * 1024;
export const MEMORY_FILE_MAX_LINES = 200;
export const DOC_FILE_MAX_BYTES = 64 * 1024;
export const DOC_DIRECTORY_MAX_ENTRIES = 50;

const FILE_UNAVAILABLE = "Instruction file is not readable for this project.";
const PATH_NOT_ALLOWED = "Path is not in this bot binding's docPaths for this project.";

export interface InstructionFileContent {
  readonly exists: boolean;
  readonly content: string;
  readonly truncated: boolean;
}

export interface DocDirectoryEntry {
  readonly name: string;
  readonly kind: "file" | "directory" | "other";
  /** Bytes; only for regular files. */
  readonly size?: number;
}

export type DocPathContent =
  | ({ readonly kind: "file" } & InstructionFileContent)
  | {
      readonly kind: "directory";
      readonly exists: true;
      readonly entries: ReadonlyArray<DocDirectoryEntry>;
      readonly truncated: boolean;
    };

export type ExternalInstructionFileResult =
  | ({
      readonly untrusted: true;
      readonly projectId: ProjectId;
      readonly name: ExternalInstructionFileName;
    } & InstructionFileContent)
  | ({
      readonly untrusted: true;
      readonly projectId: ProjectId;
      readonly path: string;
    } & DocPathContent);

/** The binding fields a doc read needs (the caller's bindings, BOT-95). */
export type DocPathBinding = Pick<ExternalMcpBotBinding, "projectId" | "docPaths">;

const EMPTY: InstructionFileContent = { exists: false, content: "", truncated: false };

/** Provider homes an instruction read must never reach, even through a project root. */
export function providerHomeRoots(input: {
  /** Synara's state dir; its provider-homes are denied when it is known. */
  readonly stateDir: string | undefined;
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
}): ReadonlyArray<string> {
  const home = input.homeDir ?? homedir();
  const env = input.env ?? process.env;
  return [
    path.join(home, ".claude"),
    path.join(home, ".codex"),
    env.CLAUDE_CONFIG_DIR?.trim(),
    env.CODEX_HOME?.trim(),
    input.stateDir ? path.join(input.stateDir, "provider-homes") : undefined,
  ].filter((root): root is string => Boolean(root));
}

const isFileNotFound = (cause: unknown) =>
  (cause as NodeJS.ErrnoException | null)?.code === "ENOENT";

const realpathOrResolved = (target: string) =>
  fs.realpath(target).catch(() => path.resolve(target));

function capContent(bytes: Buffer, overByteCap: boolean, capLines: boolean) {
  let content = new TextDecoder().decode(bytes);
  let truncated = overByteCap;
  // A byte cut can split a multi-byte character; drop the partial tail.
  if (overByteCap) content = content.replace(/�+$/u, "");
  if (capLines) {
    const lines = content.split("\n");
    if (lines.length > MEMORY_FILE_MAX_LINES) {
      content = lines.slice(0, MEMORY_FILE_MAX_LINES).join("\n");
      truncated = true;
    }
  }
  return { content, truncated };
}

/**
 * Reads AGENTS.md, CLAUDE.md or MEMORY.md from the project root only. The
 * canonical target must stay inside the canonical root and outside every
 * provider home; a missing file reads as empty.
 */
export async function readRootInstructionFile(input: {
  readonly workspaceRoot: string;
  readonly name: ExternalInstructionFileName;
  readonly deniedRoots: ReadonlyArray<string>;
}): Promise<InstructionFileContent> {
  const realRoot = await fs.realpath(input.workspaceRoot).catch(() => null);
  if (realRoot === null) return EMPTY;
  let realTarget: string;
  try {
    realTarget = await fs.realpath(path.join(realRoot, input.name));
  } catch (cause) {
    if (!isFileNotFound(cause)) throw new ToolInputError(FILE_UNAVAILABLE);
    // ENOENT also covers a dangling symlink; treat both as absent.
    return EMPTY;
  }
  const deniedRoots = await Promise.all(input.deniedRoots.map(realpathOrResolved));
  if (
    !isContainedPath(realRoot, realTarget) ||
    deniedRoots.some((denied) => isContainedPath(denied, realTarget))
  ) {
    throw new ToolInputError(FILE_UNAVAILABLE);
  }

  const isMemory = input.name === "MEMORY.md";
  const content = await readCappedTarget(realTarget, {
    maxBytes: isMemory ? MEMORY_FILE_MAX_BYTES : INSTRUCTION_FILE_MAX_BYTES,
    capLines: isMemory,
    allowDirectory: false,
  });
  if (content.kind !== "file") throw new ToolInputError(FILE_UNAVAILABLE);
  return { exists: content.exists, content: content.content, truncated: content.truncated };
}

/**
 * Opens an already canonical, contained target: a regular file is read up to
 * `maxBytes`; a directory (when allowed) lists up to 50 entries, names and
 * sizes only, without following links or recursing.
 */
async function readCappedTarget(
  realTarget: string,
  options: {
    readonly maxBytes: number;
    readonly capLines: boolean;
    readonly allowDirectory: boolean;
  },
): Promise<DocPathContent> {
  // O_NOFOLLOW refuses a link swapped in after realpath; O_NONBLOCK keeps a
  // FIFO from hanging the open before the type check below.
  const handle = await fs
    .open(realTarget, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    .catch(() => null);
  if (handle === null) throw new ToolInputError(FILE_UNAVAILABLE);
  try {
    const stat = await handle.stat();
    if (stat.isDirectory() && options.allowDirectory) return await listDocDirectory(realTarget);
    if (!stat.isFile()) throw new ToolInputError(FILE_UNAVAILABLE);
    const buffer = Buffer.alloc(options.maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const overByteCap = length > options.maxBytes;
    return {
      kind: "file",
      exists: true,
      ...capContent(
        buffer.subarray(0, Math.min(length, options.maxBytes)),
        overByteCap,
        options.capLines,
      ),
    };
  } finally {
    await handle.close();
  }
}

async function listDocDirectory(realDirectory: string): Promise<DocPathContent> {
  const dirents = (await fs.readdir(realDirectory, { withFileTypes: true })).toSorted((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const listed = dirents.slice(0, DOC_DIRECTORY_MAX_ENTRIES);
  const entries = await Promise.all(
    listed.map(async (dirent): Promise<DocDirectoryEntry> => {
      if (dirent.isDirectory()) return { name: dirent.name, kind: "directory" };
      if (!dirent.isFile()) return { name: dirent.name, kind: "other" };
      // lstat: a file swapped for a link after readdir reports the link, not its target.
      const size = await fs
        .lstat(path.join(realDirectory, dirent.name))
        .then((stat) => (stat.isFile() ? stat.size : undefined))
        .catch(() => undefined);
      return size === undefined
        ? { name: dirent.name, kind: "other" }
        : { name: dirent.name, kind: "file", size };
    }),
  );
  return {
    kind: "directory",
    exists: true,
    entries,
    truncated: dirents.length > DOC_DIRECTORY_MAX_ENTRIES,
  };
}

const toPosixRelative = (docPath: string) => {
  const normalized = path.posix.normalize(docPath.replaceAll("\\", "/")).replace(/\/+$/u, "");
  return normalized === "" ? "." : normalized;
};

/**
 * The binding `docPaths` entry that covers `requested`: an exact match or a
 * directory prefix. Null when no binding of this project lists it.
 */
export function matchBindingDocPath(
  bindings: ReadonlyArray<DocPathBinding>,
  projectId: string,
  requested: string,
): string | null {
  if (!isSafeBindingDocPath(requested)) return null;
  const target = toPosixRelative(requested);
  let match: string | null = null;
  for (const binding of bindings) {
    if (binding.projectId !== projectId) continue;
    for (const docPath of binding.docPaths) {
      if (!isSafeBindingDocPath(docPath)) continue;
      const allowed = toPosixRelative(docPath);
      const covers = allowed === target || allowed === "." || target.startsWith(`${allowed}/`);
      // Prefer the narrowest entry, so the containment base below is the tightest.
      if (covers && (match === null || allowed.length > match.length)) match = allowed;
    }
  }
  return match;
}

/**
 * Reads a path from the binding allowlist (BOT-102). Both the allowlisted
 * entry and the target are canonicalized: the target must stay inside the
 * entry, the entry inside the project root, and both outside every provider
 * home, so an in-root link cannot widen the allowlist. A missing file reads as
 * empty; files cap at 64 KiB and directories at 50 entries.
 */
export async function readBindingDocPath(input: {
  readonly workspaceRoot: string;
  readonly allowedDocPath: string;
  readonly requestedPath: string;
  readonly deniedRoots: ReadonlyArray<string>;
}): Promise<DocPathContent> {
  const realRoot = await fs.realpath(input.workspaceRoot).catch(() => null);
  if (realRoot === null) return { kind: "file", ...EMPTY };
  const resolveInRoot = async (relative: string) => {
    try {
      return await fs.realpath(path.join(realRoot, relative));
    } catch (cause) {
      if (!isFileNotFound(cause)) throw new ToolInputError(FILE_UNAVAILABLE);
      // ENOENT also covers a dangling symlink; treat both as absent.
      return null;
    }
  };
  const realAllowed = await resolveInRoot(input.allowedDocPath);
  const realTarget = realAllowed === null ? null : await resolveInRoot(input.requestedPath);
  if (realAllowed === null || realTarget === null) return { kind: "file", ...EMPTY };
  const deniedRoots = await Promise.all(input.deniedRoots.map(realpathOrResolved));
  if (
    !isContainedPath(realRoot, realAllowed) ||
    !isContainedPath(realAllowed, realTarget) ||
    deniedRoots.some(
      (denied) => isContainedPath(denied, realTarget) || isContainedPath(realTarget, denied),
    )
  ) {
    throw new ToolInputError(FILE_UNAVAILABLE);
  }
  return readCappedTarget(realTarget, {
    maxBytes: DOC_FILE_MAX_BYTES,
    capLines: false,
    allowDirectory: true,
  });
}

/**
 * `synara_read_instruction_file` for external bots: resolves the project
 * against the integration grant (BOT-22) and returns the root file, or with
 * `path` an entry of the caller's binding `docPaths` for that project
 * (BOT-102), as untrusted data. No absolute disk path is included in the result.
 */
export const readExternalInstructionFile = (
  deps: {
    readonly externalMcp: Pick<ExternalMcpServiceShape, "assertProject">;
    readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getProjectShellById">;
    readonly deniedRoots: ReadonlyArray<string>;
  },
  client: ExternalMcpVerifiedClient,
  args: Record<string, unknown>,
  /** The verified caller's bindings; without a caller no `path` is allowed. */
  bindings: ReadonlyArray<DocPathBinding> = [],
): Effect.Effect<ExternalInstructionFileResult, ToolInputError> =>
  Effect.gen(function* () {
    const projectId = yield* resolveExternalProjectId(deps.externalMcp, client, args.projectId);
    const input = yield* Schema.decodeUnknownEffect(ExternalInstructionFileInput)({
      ...args,
      projectId,
    }).pipe(
      Effect.mapError(
        () =>
          new ToolInputError(
            'Pass exactly one of "name" (AGENTS.md, CLAUDE.md or MEMORY.md) or "path" (an entry of the bot binding docPaths).',
          ),
      ),
    );
    const allowedDocPath =
      input.path === undefined ? null : matchBindingDocPath(bindings, projectId, input.path);
    if (input.path !== undefined && allowedDocPath === null) {
      return yield* Effect.fail(new ToolInputError(PATH_NOT_ALLOWED));
    }
    const project = yield* deps.snapshotQuery.getProjectShellById(projectId).pipe(
      Effect.mapError(() => new ToolInputError(FILE_UNAVAILABLE)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ToolInputError(FILE_UNAVAILABLE)),
          onSome: Effect.succeed,
        }),
      ),
    );
    const toToolError = (cause: unknown) =>
      cause instanceof ToolInputError ? cause : new ToolInputError(FILE_UNAVAILABLE);
    if (input.path !== undefined && allowedDocPath !== null) {
      const requestedPath = toPosixRelative(input.path);
      const doc = yield* Effect.tryPromise({
        try: () =>
          readBindingDocPath({
            workspaceRoot: project.workspaceRoot,
            allowedDocPath,
            requestedPath,
            deniedRoots: deps.deniedRoots,
          }),
        catch: toToolError,
      });
      return { untrusted: true as const, projectId, path: requestedPath, ...doc };
    }
    const name = input.name ?? "AGENTS.md";
    const file = yield* Effect.tryPromise({
      try: () =>
        readRootInstructionFile({
          workspaceRoot: project.workspaceRoot,
          name,
          deniedRoots: deps.deniedRoots,
        }),
      catch: toToolError,
    });
    return { untrusted: true as const, projectId, name, ...file };
  });
