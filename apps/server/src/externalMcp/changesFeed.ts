import {
  ExternalChangeKind,
  ProjectId,
  ThreadId,
  type ExternalChange,
  type ExternalChangesSinceInput,
  type ExternalChangesSinceResult,
  type OrchestrationEvent,
} from "@synara/contracts";
import { Effect, Stream } from "effect";

import { ToolInputError } from "../agentGateway/toolInput";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery";
import type { OrchestrationEventStoreShape } from "../persistence/Services/OrchestrationEventStore";
import {
  decodeExternalCursor,
  encodeExternalCursor,
  externalFilterFingerprint,
} from "./externalCursor";

export interface ChangesFeedDependencies {
  readonly events: Pick<OrchestrationEventStoreShape, "getHighWaterSequence" | "readFromSequence">;
  readonly snapshot: Pick<ProjectionSnapshotQueryShape, "getThreadShellsByIds">;
  readonly cursorKey: Effect.Effect<Uint8Array, unknown>;
}

export interface ChangesFeedClient {
  readonly integrationId: string;
  readonly allowedProjectIds: ReadonlySet<string>;
}

const DEFAULT_LIMIT = 100;
const BLOCKING_ACTIVITY_KINDS = ["approval.requested", "user-input.requested"];
const TERMINAL_SESSION_STATUSES = new Set(["ready", "interrupted", "stopped", "error"]);
const EVENT_TYPES_BY_KIND: Record<ExternalChangeKind, ReadonlyArray<OrchestrationEvent["type"]>> = {
  "thread.created": ["thread.created"],
  "thread.updated": ["thread.meta-updated", "thread.archived", "thread.unarchived"],
  "thread.blocked": ["thread.activity-appended"],
  "turn.terminal": ["thread.session-set"],
};

/** Projects one event onto a metadata-only change kind; anything else is not a change. */
function changeKind(event: OrchestrationEvent): ExternalChangeKind | null {
  switch (event.type) {
    case "thread.created":
      return "thread.created";
    case "thread.meta-updated":
    case "thread.archived":
    case "thread.unarchived":
      return "thread.updated";
    case "thread.activity-appended":
      return BLOCKING_ACTIVITY_KINDS.includes(event.payload.activity.kind)
        ? "thread.blocked"
        : null;
    case "thread.session-set":
      // ponytail: a session reaching ready with no active turn also counts, including a fresh
      // session that never ran a turn; callers re-read the thread digest to settle it.
      return event.payload.session.activeTurnId === null &&
        TERMINAL_SESSION_STATUSES.has(event.payload.session.status)
        ? "turn.terminal"
        : null;
    default:
      return null;
  }
}

/**
 * Replays orchestration events after the cursor position as metadata-only changes, dropping every
 * change whose thread is not in a granted project (or no longer exists). The cursor is HMAC-bound
 * to the integration and the kinds filter, so it cannot be replayed by another integration.
 */
export const readExternalChanges = (
  deps: ChangesFeedDependencies,
  client: ChangesFeedClient,
  input: ExternalChangesSinceInput,
) =>
  Effect.gen(function* () {
    // The fingerprint sorts and dedupes, so equal kind sets share one cursor.
    const kinds = [...new Set(input.kinds ?? ExternalChangeKind.literals)];
    const limit = input.limit ?? DEFAULT_LIMIT;
    const filterFingerprint = externalFilterFingerprint({ tool: "synara_changes_since", kinds });
    const key = yield* deps.cursorKey;
    const cursorFrom = yield* Effect.try({
      try: () => {
        const cursor = decodeExternalCursor(
          key,
          input.cursor,
          client.integrationId,
          filterFingerprint,
        );
        if (!cursor) return null;
        const { s } = cursor.position;
        if (typeof s !== "number" || !Number.isSafeInteger(s) || s < 0) {
          throw new ToolInputError('Argument "cursor" is not a valid cursor for this request.');
        }
        return s;
      },
      catch: (error) => error,
    });

    const highWater = yield* deps.events.getHighWaterSequence();
    // Retention can purge the oldest events. A cursor older than the lowest retained sequence would
    // skip them silently, so restart at the valid start and tell the caller to reconcile.
    const [oldest] = yield* Stream.runCollect(deps.events.readFromSequence(0, 1, highWater));
    const validStart = oldest ? oldest.sequence - 1 : 0;
    const resetRequired = cursorFrom !== null && cursorFrom < validStart;
    const from = resetRequired ? validStart : (cursorFrom ?? 0);
    const events = yield* Stream.runCollect(
      deps.events.readFromSequence(from, limit, highWater, {
        eventTypes: kinds.flatMap((kind) => EVENT_TYPES_BY_KIND[kind]),
        activityKinds: BLOCKING_ACTIVITY_KINDS,
      }),
    );
    // A short page means every matching event through the fence was read, so skip the gap.
    const next =
      events.length < limit ? Math.max(from, highWater) : (events.at(-1)?.sequence ?? from);

    const projectByThread = new Map<string, string>();
    for (const event of events) {
      if (event.type === "thread.created") {
        projectByThread.set(event.payload.threadId, event.payload.projectId);
      }
    }
    const unresolved = [
      ...new Set(
        events
          .filter((event) => event.aggregateKind === "thread")
          .map((event) => event.aggregateId)
          .filter((threadId) => !projectByThread.has(threadId)),
      ),
    ].map((threadId) => ThreadId.makeUnsafe(threadId));
    if (unresolved.length > 0) {
      for (const shell of yield* deps.snapshot.getThreadShellsByIds(unresolved)) {
        projectByThread.set(shell.id, shell.projectId);
      }
    }

    const changes: ExternalChange[] = [];
    for (const event of events) {
      const kind = changeKind(event);
      const projectId = projectByThread.get(event.aggregateId);
      if (!kind || !kinds.includes(kind) || !projectId) continue;
      if (!client.allowedProjectIds.has(projectId)) continue;
      changes.push({
        sequence: event.sequence,
        kind,
        projectId: ProjectId.makeUnsafe(projectId),
        threadId: ThreadId.makeUnsafe(event.aggregateId),
        occurredAt: event.occurredAt,
      });
    }

    return {
      changes,
      nextCursor: encodeExternalCursor(key, {
        integrationId: client.integrationId,
        filterFingerprint,
        position: { s: next },
      }),
      resetRequired,
    } satisfies ExternalChangesSinceResult;
  });
