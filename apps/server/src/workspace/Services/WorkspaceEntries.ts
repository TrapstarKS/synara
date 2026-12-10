import { Data, Effect, ServiceMap } from "effect";

import type {
  FilesystemBrowseInput,
  FilesystemBrowseResult,
  FilesystemStatInput,
  FilesystemStatResult,
  FilesystemCreateFolderInput,
  ProjectDiscoverScriptsInput,
  ProjectDiscoverScriptsResult,
  ProjectListDirectoriesInput,
  ProjectListDirectoriesResult,
  ProjectPrewarmSearchIndexInput,
  ProjectPrewarmSearchIndexResult,
  ProjectResolveWorkspaceFileReferencesInput,
  ProjectResolveWorkspaceFileReferencesResult,
  ProjectResolveEntryInput,
  ProjectResolveEntryResult,
  ProjectSearchContentInput,
  ProjectSearchContentResult,
  ProjectSearchEntriesInput,
  ProjectSearchEntriesResult,
  ProjectSearchLocalEntriesInput,
  ProjectSearchLocalEntriesResult,
} from "@synara/contracts";

export interface WorkspaceContentSearchOptions {
  readonly signal?: AbortSignal;
  /** Applied to both indexed and canonical paths before reading any content. */
  readonly allowFile?: (relativePath: string) => boolean;
}

export interface WorkspaceEntriesShape {
  readonly stat: (
    input: FilesystemStatInput,
  ) => Effect.Effect<FilesystemStatResult, WorkspaceEntriesError>;
  readonly browse: (
    input: FilesystemBrowseInput,
  ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesError>;
  readonly createFolder: (
    input: FilesystemCreateFolderInput,
  ) => Effect.Effect<string, WorkspaceEntriesError>;
  readonly search: (
    input: ProjectSearchEntriesInput,
  ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
  readonly searchContent: (
    input: ProjectSearchContentInput,
    options?: WorkspaceContentSearchOptions,
  ) => Effect.Effect<ProjectSearchContentResult, WorkspaceEntriesError>;
  // Fire-and-forget index warm-up; resolves before the build completes.
  readonly prewarmSearchIndex: (
    input: ProjectPrewarmSearchIndexInput,
  ) => Effect.Effect<ProjectPrewarmSearchIndexResult, WorkspaceEntriesError>;
  readonly discoverScripts: (
    input: ProjectDiscoverScriptsInput,
  ) => Effect.Effect<ProjectDiscoverScriptsResult, WorkspaceEntriesError>;
  readonly listDirectories: (
    input: ProjectListDirectoriesInput,
  ) => Effect.Effect<ProjectListDirectoriesResult, WorkspaceEntriesError>;
  readonly searchLocal: (
    input: ProjectSearchLocalEntriesInput,
  ) => Effect.Effect<ProjectSearchLocalEntriesResult, WorkspaceEntriesError>;
  // Resolve a bare/partial workspace-relative reference (basename or tail path)
  // to a unique tracked file's path, or null when zero/multiple files match.
  readonly resolveFileBySuffix: (input: {
    readonly cwd: string;
    readonly relativePath: string;
  }) => Effect.Effect<string | null, WorkspaceEntriesError>;
  readonly resolveFileReferences: (
    input: ProjectResolveWorkspaceFileReferencesInput,
  ) => Effect.Effect<ProjectResolveWorkspaceFileReferencesResult, WorkspaceEntriesError>;
  readonly resolveEntry: (
    input: ProjectResolveEntryInput,
  ) => Effect.Effect<ProjectResolveEntryResult, WorkspaceEntriesError>;
  readonly invalidate: (cwd: string) => Effect.Effect<void, never>;
}

export class WorkspaceEntries extends ServiceMap.Service<WorkspaceEntries, WorkspaceEntriesShape>()(
  "synara/workspace/Services/WorkspaceEntries",
) {}

export class WorkspaceEntriesError extends Data.TaggedError("WorkspaceEntriesError")<{
  readonly message: string;
  readonly cause?: unknown;
}> {}

export function toWorkspaceEntriesError(operation: string, cause: unknown): WorkspaceEntriesError {
  return new WorkspaceEntriesError({
    message: cause instanceof Error ? cause.message : `Failed to ${operation}: ${String(cause)}`,
    cause,
  });
}
