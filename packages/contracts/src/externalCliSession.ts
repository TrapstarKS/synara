import { Schema } from "effect";

import { IsoDateTime } from "./baseSchemas";

// Live Claude/Codex CLI sessions running outside Synara (#101). The server reads other
// apps' transcripts, so this contract carries metadata only: no transcript text, no
// path, no prompt. projectLabel is the single free-text field and holds a folder
// basename at most (decision D1). Every struct rejects extra keys so a new field has to
// be added here on purpose.

const strict = { parseOptions: { onExcessProperty: "error" } } as const;

export const EXTERNAL_CLI_SESSION_PROJECT_LABEL_MAX_LENGTH = 255;

/** sha256 hex of the transcript path; the path itself never leaves the server. */
export const ExternalCliSessionId = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export type ExternalCliSessionId = typeof ExternalCliSessionId.Type;

export const ExternalCliSessionProvider = Schema.Literals(["claude", "codex"]);
export type ExternalCliSessionProvider = typeof ExternalCliSessionProvider.Type;

export const ExternalCliSessionState = Schema.Literals(["working", "done"]);
export type ExternalCliSessionState = typeof ExternalCliSessionState.Type;

/** A folder basename: non-empty, bounded, no path separators. */
export const ExternalCliSessionProjectLabel = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isMaxLength(EXTERNAL_CLI_SESSION_PROJECT_LABEL_MAX_LENGTH),
  Schema.isPattern(/^[^/\\]+$/),
);

export const ExternalCliSession = Schema.Struct({
  id: ExternalCliSessionId,
  provider: ExternalCliSessionProvider,
  state: ExternalCliSessionState,
  lastWriteAt: IsoDateTime,
  startedAt: IsoDateTime,
  projectLabel: Schema.optional(ExternalCliSessionProjectLabel),
}).annotate(strict);
export type ExternalCliSession = typeof ExternalCliSession.Type;

export const ExternalCliSessionListInput = Schema.Struct({}).annotate(strict);

export const ExternalCliSessionListResult = Schema.Struct({
  sessions: Schema.Array(ExternalCliSession),
}).annotate(strict);
export type ExternalCliSessionListResult = typeof ExternalCliSessionListResult.Type;

export const ExternalCliSessionStreamEvent = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("snapshot"),
    sessions: Schema.Array(ExternalCliSession),
  }).annotate(strict),
  Schema.Struct({
    type: Schema.Literal("session-upserted"),
    session: ExternalCliSession,
  }).annotate(strict),
  Schema.Struct({
    type: Schema.Literal("session-removed"),
    sessionId: ExternalCliSessionId,
  }).annotate(strict),
]);
export type ExternalCliSessionStreamEvent = typeof ExternalCliSessionStreamEvent.Type;

/** Import a listed session as a thread (D9). Only the id crosses the wire; the server
 * resolves it to the transcript it scanned, so a client can never name a path. */
export const ExternalCliSessionImportInput = Schema.Struct({
  sessionId: ExternalCliSessionId,
}).annotate(strict);
export type ExternalCliSessionImportInput = typeof ExternalCliSessionImportInput.Type;
