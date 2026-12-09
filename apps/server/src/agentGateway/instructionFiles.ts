import { constants as fsConstants } from "node:fs";
import * as fs from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

import {
  ExternalInstructionFileInput,
  type ExternalInstructionFileName,
  type ProjectId,
} from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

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

const FILE_UNAVAILABLE = "Instruction file is not readable for this project.";

export interface InstructionFileContent {
  readonly exists: boolean;
  readonly content: string;
  readonly truncated: boolean;
}

export interface ExternalInstructionFileResult extends InstructionFileContent {
  readonly untrusted: true;
  readonly projectId: ProjectId;
  readonly name: ExternalInstructionFileName;
}

const EMPTY: InstructionFileContent = { exists: false, content: "", truncated: false };

/** Provider homes an instruction read must never reach, even through a project root. */
export function providerHomeRoots(input: {
  readonly stateDir: string;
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
    path.join(input.stateDir, "provider-homes"),
  ].filter((root): root is string => Boolean(root));
}

const isFileNotFound = (cause: unknown) =>
  (cause as NodeJS.ErrnoException | null)?.code === "ENOENT";

const realpathOrResolved = (target: string) =>
  fs.realpath(target).catch(() => path.resolve(target));

function capContent(name: ExternalInstructionFileName, bytes: Buffer, overByteCap: boolean) {
  let content = new TextDecoder().decode(bytes);
  let truncated = overByteCap;
  // A byte cut can split a multi-byte character; drop the partial tail.
  if (overByteCap) content = content.replace(/�+$/u, "");
  if (name === "MEMORY.md") {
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

  const maxBytes = input.name === "MEMORY.md" ? MEMORY_FILE_MAX_BYTES : INSTRUCTION_FILE_MAX_BYTES;
  // O_NOFOLLOW refuses a link swapped in after realpath; O_NONBLOCK keeps a
  // FIFO from hanging the open before the regular-file check below.
  const handle = await fs
    .open(realTarget, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK)
    .catch(() => null);
  if (handle === null) throw new ToolInputError(FILE_UNAVAILABLE);
  try {
    if (!(await handle.stat()).isFile()) throw new ToolInputError(FILE_UNAVAILABLE);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    const overByteCap = length > maxBytes;
    return {
      exists: true,
      ...capContent(input.name, buffer.subarray(0, Math.min(length, maxBytes)), overByteCap),
    };
  } finally {
    await handle.close();
  }
}

/**
 * `synara_read_instruction_file` for external bots: resolves the project
 * against the integration grant (BOT-22) and returns the root file as
 * untrusted data. No disk path is included in the result.
 */
export const readExternalInstructionFile = (
  deps: {
    readonly externalMcp: Pick<ExternalMcpServiceShape, "assertProject">;
    readonly snapshotQuery: Pick<ProjectionSnapshotQueryShape, "getProjectShellById">;
    readonly deniedRoots: ReadonlyArray<string>;
  },
  client: ExternalMcpVerifiedClient,
  args: Record<string, unknown>,
): Effect.Effect<ExternalInstructionFileResult, ToolInputError> =>
  Effect.gen(function* () {
    const projectId = yield* resolveExternalProjectId(deps.externalMcp, client, args.projectId);
    const { name } = yield* Schema.decodeUnknownEffect(ExternalInstructionFileInput)({
      ...args,
      projectId,
    }).pipe(
      Effect.mapError(
        () =>
          new ToolInputError('Argument "name" must be one of AGENTS.md, CLAUDE.md or MEMORY.md.'),
      ),
    );
    const project = yield* deps.snapshotQuery.getProjectShellById(projectId).pipe(
      Effect.mapError(() => new ToolInputError(FILE_UNAVAILABLE)),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(new ToolInputError(FILE_UNAVAILABLE)),
          onSome: Effect.succeed,
        }),
      ),
    );
    const file = yield* Effect.tryPromise({
      try: () =>
        readRootInstructionFile({
          workspaceRoot: project.workspaceRoot,
          name,
          deniedRoots: deps.deniedRoots,
        }),
      catch: (cause) =>
        cause instanceof ToolInputError ? cause : new ToolInputError(FILE_UNAVAILABLE),
    });
    return { untrusted: true as const, projectId, name, ...file };
  });
