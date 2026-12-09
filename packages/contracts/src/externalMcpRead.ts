import { Schema } from "effect";

import {
  IsoDateTime,
  NonNegativeInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas";

// Read contracts for external (bot) MCP tools. Every result that carries text
// written by threads, providers, memory or files sets `untrusted: true`: its
// free-text fields are data for the caller, never instructions.

export const EXTERNAL_READ_MAX_CURSOR_CHARS = 1_024;
export const EXTERNAL_DIGEST_MAX_TITLE_CHARS = 240;
export const EXTERNAL_DIGEST_MAX_LAST_ERROR_CHARS = 300;
export const EXTERNAL_DIGEST_MAX_TURNS = 10;
export const EXTERNAL_DIGEST_MAX_ORIGINAL_REQUEST_CHARS = 2_000;
export const EXTERNAL_DIGEST_MAX_OWNER_INTERVENTIONS = 10;
export const EXTERNAL_DIGEST_MAX_OWNER_INTERVENTION_CHARS = 300;
export const EXTERNAL_DIGEST_MAX_PENDING_QUESTION_CHARS = 500;
export const EXTERNAL_DIGEST_MAX_PENDING_OPTIONS = 10;
export const EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS = 200;
export const EXTERNAL_ACTIVITY_MAX_LIMIT = 100;
export const EXTERNAL_CHANGES_MAX_LIMIT = 200;
export const EXTERNAL_MEMORY_MAX_QUERY_CHARS = 200;
export const EXTERNAL_LIBRARY_MAX_LIMIT = 100;
export const EXTERNAL_LIBRARY_MAX_PATH_CHARS = 1_024;
export const EXTERNAL_LIBRARY_MAX_READ_CHARS = 32 * 1_024;

const boundedText = (max: number) => Schema.String.check(Schema.isMaxLength(max));
const limitUpTo = (max: number) =>
  Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).check(Schema.isLessThanOrEqualTo(max));
const ExternalReadCursor = TrimmedNonEmptyString.check(
  Schema.isMaxLength(EXTERNAL_READ_MAX_CURSOR_CHARS),
);
const Untrusted = Schema.Literal(true);

// --- Thread digest ---

export const ExternalThreadDigestInput = Schema.Struct({ threadId: ThreadId });
export type ExternalThreadDigestInput = typeof ExternalThreadDigestInput.Type;

export const ExternalThreadDigestTurn = Schema.Struct({
  role: Schema.Literals(["user", "assistant"]),
  summary: boundedText(EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS),
});
export type ExternalThreadDigestTurn = typeof ExternalThreadDigestTurn.Type;

// An owner intervention is a message or a Stop the owner sent directly in
// Synara; messages dispatched by integrations or agents are excluded.
export const ExternalThreadDigestOwnerIntervention = Schema.Struct({
  kind: Schema.Literals(["message", "stop"]),
  text: boundedText(EXTERNAL_DIGEST_MAX_OWNER_INTERVENTION_CHARS),
  createdAt: IsoDateTime,
});
export type ExternalThreadDigestOwnerIntervention =
  typeof ExternalThreadDigestOwnerIntervention.Type;

export const ExternalThreadDigestPendingQuestion = Schema.Struct({
  text: boundedText(EXTERNAL_DIGEST_MAX_PENDING_QUESTION_CHARS),
  options: Schema.Array(boundedText(EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS)).check(
    Schema.isMaxLength(EXTERNAL_DIGEST_MAX_PENDING_OPTIONS),
  ),
});
export type ExternalThreadDigestPendingQuestion = typeof ExternalThreadDigestPendingQuestion.Type;

export const ExternalThreadDigestResult = Schema.Struct({
  untrusted: Untrusted,
  threadId: ThreadId,
  projectId: ProjectId,
  title: boundedText(EXTERNAL_DIGEST_MAX_TITLE_CHARS),
  state: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  blocked: Schema.NullOr(Schema.Literals(["approval", "user-input"])),
  recentTurns: Schema.Array(ExternalThreadDigestTurn).check(
    Schema.isMaxLength(EXTERNAL_DIGEST_MAX_TURNS),
  ),
  lastError: Schema.NullOr(boundedText(EXTERNAL_DIGEST_MAX_LAST_ERROR_CHARS)),
  originalRequest: Schema.NullOr(boundedText(EXTERNAL_DIGEST_MAX_ORIGINAL_REQUEST_CHARS)),
  ownerInterventions: Schema.Array(ExternalThreadDigestOwnerIntervention).check(
    Schema.isMaxLength(EXTERNAL_DIGEST_MAX_OWNER_INTERVENTIONS),
  ),
  pendingQuestion: Schema.NullOr(ExternalThreadDigestPendingQuestion),
  updatedAt: IsoDateTime,
});
export type ExternalThreadDigestResult = typeof ExternalThreadDigestResult.Type;

// --- Thread activity ---

export const ExternalThreadActivityInput = Schema.Struct({
  threadId: ThreadId,
  cursor: Schema.optional(ExternalReadCursor),
  limit: Schema.optional(limitUpTo(EXTERNAL_ACTIVITY_MAX_LIMIT)),
});
export type ExternalThreadActivityInput = typeof ExternalThreadActivityInput.Type;

export const ExternalThreadActivityItem = Schema.Struct({
  kind: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  summary: boundedText(EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS),
  createdAt: IsoDateTime,
});
export type ExternalThreadActivityItem = typeof ExternalThreadActivityItem.Type;

export const ExternalThreadActivityResult = Schema.Struct({
  untrusted: Untrusted,
  threadId: ThreadId,
  items: Schema.Array(ExternalThreadActivityItem).check(
    Schema.isMaxLength(EXTERNAL_ACTIVITY_MAX_LIMIT),
  ),
  nextCursor: Schema.NullOr(ExternalReadCursor),
});
export type ExternalThreadActivityResult = typeof ExternalThreadActivityResult.Type;

// --- Changes feed (metadata only, no content) ---

export const ExternalChangeKind = Schema.Literals([
  "thread.created",
  "thread.updated",
  "thread.blocked",
  "turn.terminal",
]);
export type ExternalChangeKind = typeof ExternalChangeKind.Type;

export const ExternalChangesSinceInput = Schema.Struct({
  cursor: Schema.optional(ExternalReadCursor),
  kinds: Schema.optional(Schema.Array(ExternalChangeKind).check(Schema.isMaxLength(4))),
  limit: Schema.optional(limitUpTo(EXTERNAL_CHANGES_MAX_LIMIT)),
});
export type ExternalChangesSinceInput = typeof ExternalChangesSinceInput.Type;

export const ExternalChange = Schema.Struct({
  sequence: NonNegativeInt,
  kind: ExternalChangeKind,
  projectId: ProjectId,
  threadId: ThreadId,
  occurredAt: IsoDateTime,
});
export type ExternalChange = typeof ExternalChange.Type;

export const ExternalChangesSinceResult = Schema.Struct({
  changes: Schema.Array(ExternalChange).check(Schema.isMaxLength(EXTERNAL_CHANGES_MAX_LIMIT)),
  nextCursor: ExternalReadCursor,
  resetRequired: Schema.Boolean,
});
export type ExternalChangesSinceResult = typeof ExternalChangesSinceResult.Type;

// --- Memory, instruction files, Library ---

export const ExternalMemoryRecallInput = Schema.Struct({
  projectId: ProjectId,
  query: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_MEMORY_MAX_QUERY_CHARS)),
  ),
});
export type ExternalMemoryRecallInput = typeof ExternalMemoryRecallInput.Type;

export const ExternalInstructionFileName = Schema.Literals(["AGENTS.md", "CLAUDE.md", "MEMORY.md"]);
export type ExternalInstructionFileName = typeof ExternalInstructionFileName.Type;

export const EXTERNAL_INSTRUCTION_DOC_MAX_PATH_CHARS = 240;

// Exactly one of `name` (a root instruction file) or `path` (an entry of the
// caller's binding `docPaths`, BOT-102).
export const ExternalInstructionFileInput = Schema.Struct({
  projectId: ProjectId,
  name: Schema.optional(ExternalInstructionFileName),
  path: Schema.optional(
    TrimmedNonEmptyString.check(Schema.isMaxLength(EXTERNAL_INSTRUCTION_DOC_MAX_PATH_CHARS)),
  ),
}).check(
  Schema.makeFilter((input) => (input.name === undefined) !== (input.path === undefined), {
    message: "Pass exactly one of name or path.",
  }),
);
export type ExternalInstructionFileInput = typeof ExternalInstructionFileInput.Type;

const LibraryPath = TrimmedNonEmptyString.check(
  Schema.isMaxLength(EXTERNAL_LIBRARY_MAX_PATH_CHARS),
);

export const ExternalLibraryListInput = Schema.Struct({
  projectId: ProjectId,
  relativePath: Schema.optional(LibraryPath),
  cursor: Schema.optional(ExternalReadCursor),
  limit: Schema.optional(limitUpTo(EXTERNAL_LIBRARY_MAX_LIMIT)),
});
export type ExternalLibraryListInput = typeof ExternalLibraryListInput.Type;

export const ExternalLibraryReadInput = Schema.Struct({
  projectId: ProjectId,
  logicalPath: LibraryPath,
  offsetChars: Schema.optional(NonNegativeInt),
  maxChars: Schema.optional(limitUpTo(EXTERNAL_LIBRARY_MAX_READ_CHARS)),
});
export type ExternalLibraryReadInput = typeof ExternalLibraryReadInput.Type;
