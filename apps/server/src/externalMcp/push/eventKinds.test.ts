import {
  EventId,
  ExternalMcpPushEnvelope,
  type OrchestrationEvent,
  ProjectId,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { deriveExternalPushKinds, type ExternalPushThreadProjection } from "./eventKinds.ts";

const threadId = ThreadId.makeUnsafe("thread-1");
const turnId = TurnId.makeUnsafe("turn-1");
const at = "2026-12-08T00:00:00.000Z";
const done = "2026-12-08T00:01:00.000Z";

const base = {
  sequence: 1,
  eventId: EventId.makeUnsafe("event-1"),
  aggregateKind: "thread",
  aggregateId: threadId,
  occurredAt: at,
  commandId: null,
  causationEventId: null,
  correlationId: null,
  metadata: {},
} as const;

const sessionSet = (status: "ready" | "error" | "interrupted" | "running") =>
  ({
    ...base,
    type: "thread.session-set",
    payload: {
      threadId,
      session: {
        threadId,
        status,
        providerName: null,
        runtimeMode: "full-access",
        activeTurnId: status === "running" ? turnId : null,
        lastError: status === "error" ? "Provider crashed: /secret/path" : null,
        updatedAt: done,
      },
    },
  }) as OrchestrationEvent;

const activity = (kind: string, payload: unknown, metadata: Record<string, string> = {}) =>
  ({
    ...base,
    metadata,
    type: "thread.activity-appended",
    payload: {
      threadId,
      activity: {
        id: EventId.makeUnsafe("activity-1"),
        tone: "approval",
        kind,
        summary: "Run rm -rf secret",
        payload,
        turnId,
        createdAt: at,
      },
    },
  }) as OrchestrationEvent;

const projection = (
  state: "running" | "completed" | "error" | "interrupted" | null,
  awaiting: ReadonlyArray<string> = [],
): ExternalPushThreadProjection => ({
  projectId: ProjectId.makeUnsafe("project-1"),
  latestTurn:
    state === null ? null : { turnId, state, completedAt: state === "running" ? null : done },
  awaitingRequestIds: new Set(awaiting),
});

const assertContentFree = (events: ReturnType<typeof deriveExternalPushKinds>) => {
  for (const { envelope } of events) {
    Schema.decodeUnknownSync(ExternalMcpPushEnvelope)({ ...envelope, deliveryId: "d-1" });
    expect(JSON.stringify(envelope)).not.toMatch(/secret/);
  }
};

describe("deriveExternalPushKinds", () => {
  it.each([
    ["completed", "turn-completed"],
    ["error", "turn-failed"],
    ["interrupted", "turn-interrupted"],
  ] as const)("emits one %s turn event keyed by thread, turn and kind", (state, kind) => {
    const events = deriveExternalPushKinds(sessionSet("ready"), projection(state));
    expect(events).toEqual([
      {
        dedupeKey: `thread-1:turn-1:${kind}`,
        envelope: {
          type: "synara.event.v1",
          kind,
          threadId,
          projectId: "project-1",
          turnId,
          occurredAt: done,
        },
      },
    ]);
    assertContentFree(events);
  });

  it("is replay-stable: the same terminal turn yields the same dedupe key", () => {
    const first = deriveExternalPushKinds(sessionSet("error"), projection("error"));
    const replay = deriveExternalPushKinds(sessionSet("ready"), projection("error"));
    expect(replay.map((event) => event.dedupeKey)).toEqual(first.map((event) => event.dedupeKey));
  });

  it("emits nothing while the turn is live or absent", () => {
    expect(deriveExternalPushKinds(sessionSet("running"), projection("running"))).toEqual([]);
    expect(deriveExternalPushKinds(sessionSet("ready"), projection(null))).toEqual([]);
  });

  it("ignores events that are not the lifecycle authority", () => {
    const diff = { ...base, type: "thread.turn-diff-completed", payload: {} } as OrchestrationEvent;
    expect(deriveExternalPushKinds(diff, projection("completed"))).toEqual([]);
  });

  it.each(["approval.requested", "user-input.requested"])(
    "emits blocked per request id for %s",
    (kind) => {
      const events = deriveExternalPushKinds(
        activity(kind, { requestId: "req-1", command: "secret" }),
        projection("running", ["req-1"]),
      );
      expect(events).toEqual([
        {
          dedupeKey: "thread-1:req-1:blocked",
          envelope: {
            type: "synara.event.v1",
            kind: "blocked",
            threadId,
            projectId: "project-1",
            turnId,
            requestId: "req-1",
            occurredAt: at,
          },
        },
      ]);
      assertContentFree(events);
    },
  );

  it("falls back to the metadata request id", () => {
    const events = deriveExternalPushKinds(
      activity("approval.requested", null, { requestId: "req-2" }),
      projection("running", ["req-2"]),
    );
    expect(events.map((event) => event.dedupeKey)).toEqual(["thread-1:req-2:blocked"]);
  });

  it("skips answered requests and non-blocking activities", () => {
    const answered = activity("approval.requested", { requestId: "req-1" });
    expect(deriveExternalPushKinds(answered, projection("running"))).toEqual([]);
    const resolved = activity("approval.resolved", { requestId: "req-1" });
    expect(deriveExternalPushKinds(resolved, projection("running", ["req-1"]))).toEqual([]);
  });
});
