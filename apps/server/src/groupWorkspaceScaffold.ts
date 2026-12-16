// FILE: groupWorkspaceScaffold.ts
// Purpose: Owns the managed Group workspace layout — mkdir of the group folder and the
//          agent-facing instruction files (AGENTS.md/CLAUDE.md). Instructions are only
//          written when missing so user edits are never clobbered. Also owns the
//          delete-time cleanup: a group folder is removed only when everything left
//          inside is something Synara generated.
// Layer: Server workspace helper
// Exports: slugifyGroupTitle, pickGroupWorkspaceSlot, ensureGroupWorkspaceInstructionsFiles,
//          prepareGroupWorkspaceRoot, cleanupGroupWorkspaceRoot

import * as fs from "node:fs/promises";
import * as path from "node:path";

import { slugifyGroupTitle } from "@synara/shared/groupSlug";
import { isWorkspaceRootWithin, workspaceRootsEqual } from "@synara/shared/threadWorkspace";
import { Effect, FileSystem, Path } from "effect";

export { slugifyGroupTitle };

/**
 * Picks the folder for a new hub the way every create path does: the bare
 * slug, then `-2`, `-3`… A candidate is taken when another live hub owns that
 * folder, a directory with that name (case-insensitive) already sits under the
 * hubs root, or `isTaken` refuses its suffix (the server-side create also keeps
 * the hub name free with the same number).
 */
export function pickGroupWorkspaceSlot(input: {
  readonly groupsWorkspaceRoot: string;
  readonly baseSlug: string;
  readonly takenRoots: ReadonlyArray<string>;
  /** Directory names already under the hubs root, lower-cased. */
  readonly takenDirNames: ReadonlySet<string>;
  readonly join: (root: string, name: string) => string;
  readonly isTaken?: (suffix: number) => boolean;
}): { readonly workspaceRoot: string; readonly suffix: number } {
  for (let suffix = 1; ; suffix += 1) {
    const slug = suffix === 1 ? input.baseSlug : `${input.baseSlug}-${suffix}`;
    const candidateRoot = input.join(input.groupsWorkspaceRoot, slug);
    const claimedByProject = input.takenRoots.some((root) =>
      workspaceRootsEqual(root, candidateRoot),
    );
    if (
      !claimedByProject &&
      !input.takenDirNames.has(slug.toLowerCase()) &&
      !(input.isTaken?.(suffix) ?? false)
    ) {
      return { workspaceRoot: candidateRoot, suffix };
    }
  }
}

const GROUP_WORKSPACE_INSTRUCTIONS = `# Hub workspace

This folder is the coordinator's scratch space for this Synara Hub.

The hub's instructions live in Synara Hub settings (Memory → Instructions).
Do not treat this folder as the source of those instructions.

Keep working files here. Do not create Studio-style Inbox/Context/Logs/Skills/Outbox
directories — those belong to Studio, not Hubs.
`;

const INSTRUCTION_FILE_NAMES = ["AGENTS.md", "CLAUDE.md"] as const;

const CLEANUP_IGNORED_ENTRY_NAMES = new Set([".DS_Store"]);
const CLEANUP_GENERATED_FILE_NAMES = new Set<string>(INSTRUCTION_FILE_NAMES);

/** Callers treat failures as non-fatal: instructions must never block creating or using the Group container */
export const ensureGroupWorkspaceInstructionsFiles = Effect.fnUntraced(function* (
  workspaceRoot: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  for (const fileName of INSTRUCTION_FILE_NAMES) {
    const filePath = path.join(workspaceRoot, fileName);
    const exists = yield* fileSystem.exists(filePath);
    if (exists) {
      continue;
    }
    yield* fileSystem.writeFileString(filePath, GROUP_WORKSPACE_INSTRUCTIONS);
  }
});

export const prepareGroupWorkspaceRoot = Effect.fnUntraced(function* (workspaceRoot: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem.makeDirectory(workspaceRoot, { recursive: true });
  yield* ensureGroupWorkspaceInstructionsFiles(workspaceRoot);
});

export interface GroupWorkspaceCleanupResult {
  readonly status: "removed" | "kept" | "skipped";
  readonly workspaceRoot: string;
}

/** Never follows symlinks and swallows errors: the group is already deleted, so cleanup must not fail it */
export const cleanupGroupWorkspaceRoot = (input: {
  readonly workspaceRoot: string;
  readonly groupsWorkspaceRoot: string;
}): Effect.Effect<GroupWorkspaceCleanupResult> =>
  Effect.promise(async () => {
    const { workspaceRoot, groupsWorkspaceRoot } = input;
    const skip = (): GroupWorkspaceCleanupResult => ({ status: "skipped", workspaceRoot });
    if (
      !isWorkspaceRootWithin(workspaceRoot, groupsWorkspaceRoot) ||
      !workspaceRootsEqual(path.dirname(workspaceRoot), groupsWorkspaceRoot)
    ) {
      return skip();
    }
    const stat = await fs.lstat(workspaceRoot).catch(() => null);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      return skip();
    }
    const entries = await fs.readdir(workspaceRoot, { withFileTypes: true }).catch(() => null);
    if (entries === null) {
      return skip();
    }
    for (const entry of entries) {
      if (CLEANUP_IGNORED_ENTRY_NAMES.has(entry.name)) {
        continue;
      }
      if (CLEANUP_GENERATED_FILE_NAMES.has(entry.name) && entry.isFile()) {
        const contents = await fs
          .readFile(path.join(workspaceRoot, entry.name), "utf8")
          .catch(() => null);
        if (contents === GROUP_WORKSPACE_INSTRUCTIONS) {
          continue;
        }
      }
      return { status: "kept", workspaceRoot };
    }
    const removed = await fs
      .rm(workspaceRoot, { recursive: true, force: true })
      .then(() => true)
      .catch(() => false);
    return { status: removed ? "removed" : "skipped", workspaceRoot };
  });
