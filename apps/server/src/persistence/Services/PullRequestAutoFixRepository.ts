/**
 * Durable "Auto-fix CI" state, one row per watched pull request of a chat. A row exists only
 * while auto-fix is on for that PR; turning it off deletes the row.
 */
import {
  IsoDateTime,
  NonNegativeInt,
  PullRequestAutoFixState,
  ThreadId,
  TrimmedNonEmptyString,
} from "@synara/contracts";
import { Schema, ServiceMap } from "effect";
import type { Effect } from "effect";

import type { PersistenceDecodeError, PersistenceSqlError } from "../Errors.ts";

export type PullRequestAutoFixRepositoryError = PersistenceSqlError | PersistenceDecodeError;

export const PullRequestAutoFixThreadInput = Schema.Struct({ threadId: ThreadId });
export type PullRequestAutoFixThreadInput = typeof PullRequestAutoFixThreadInput.Type;

export const PullRequestAutoFixKey = Schema.Struct({
  threadId: ThreadId,
  pullRequestUrl: TrimmedNonEmptyString,
});
export type PullRequestAutoFixKey = typeof PullRequestAutoFixKey.Type;

/**
 * Server-only cursor of the PR watch (reviews, comments, conflicts), so each event wakes the
 * chat once. Absent until the first read records a baseline.
 */
export const PullRequestWatchCursor = Schema.Struct({
  /** Newest remark time already handled, and the IDs handled at exactly that time. */
  remarksThrough: IsoDateTime,
  remarkIds: Schema.Array(Schema.String),
  /** The chat was already told about the conflict on `headSha`. */
  conflicting: Schema.Boolean,
  headSha: Schema.NullOr(Schema.String),
  /** Comment-only wakes in a row without a push or another kind of news. */
  commentWakes: NonNegativeInt,
});
export type PullRequestWatchCursor = typeof PullRequestWatchCursor.Type;

/** A stored row: the public state plus the watcher's private cursor. */
export type PullRequestAutoFixRecord = PullRequestAutoFixState & {
  readonly watch?: PullRequestWatchCursor | null;
};

export interface PullRequestAutoFixRepositoryShape {
  readonly listByThread: (
    input: PullRequestAutoFixThreadInput,
  ) => Effect.Effect<ReadonlyArray<PullRequestAutoFixRecord>, PullRequestAutoFixRepositoryError>;

  /** Rows the watcher should poll: everything not paused. */
  readonly listActive: () => Effect.Effect<
    ReadonlyArray<PullRequestAutoFixRecord>,
    PullRequestAutoFixRepositoryError
  >;

  /** Writes the whole row; a record without `watch` clears the cursor. */
  readonly upsert: (
    state: PullRequestAutoFixRecord,
  ) => Effect.Effect<void, PullRequestAutoFixRepositoryError>;

  readonly delete: (
    key: PullRequestAutoFixKey,
  ) => Effect.Effect<void, PullRequestAutoFixRepositoryError>;
}

export class PullRequestAutoFixRepository extends ServiceMap.Service<
  PullRequestAutoFixRepository,
  PullRequestAutoFixRepositoryShape
>()("synara/persistence/Services/PullRequestAutoFixRepository/PullRequestAutoFixRepository") {}
