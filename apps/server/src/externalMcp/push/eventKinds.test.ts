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
  createdByAgent = true,
): ExternalPushThreadProjection => ({
  projectId: ProjectId.makeUnsafe("project-1"),
  latestTurn:
    state === null ? null : { turnId, state, completedAt: state === "running" ? null : done },
  awaitingRequestIds: new Set(awaiting),
  createdByAgent,
});

const message = (
  messageId: string,
  overrides: Record<string, unknown> = {},
  commandId: string | null = null,
) =>
  ({
    ...base,
    commandId,
    type: "thread.message-sent",
    payload: {
      threadId,
      messageId,
      role: "user",
      text: "pode parar: secret plan",
      turnId,
      streaming: false,
      source: "native",
      createdAt: at,
      updatedAt: at,
      ...overrides,
    },
  }) as OrchestrationEvent;

const interrupt = (requestedBy?: "user" | "agent" | "system", commandId: string | null = null) =>
  ({
    ...base,
    commandId,
    type: "thread.turn-interrupt-requested",
    payload: { threadId, turnId, ...(requestedBy ? { requestedBy } : {}), createdAt: at },
  }) as OrchestrationEvent;

const response = (type: "approval" | "user-input", commandId: string | null = null) =>
  ({
    ...base,
    commandId,
    type: `thread.${type}-response-requested`,
    payload:
      type === "approval"
        ? { threadId, requestId: "req-1", decision: "accept", createdAt: at }
        : { threadId, requestId: "req-1", answers: { q: "secret" }, createdAt: at },
  }) as OrchestrationEvent;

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

  it("emits owner-intervened once per owner message, keyed by message id", () => {
    const events = deriveExternalPushKinds(message("msg-owner"), projection("running"));
    expect(events).toEqual([
      {
        dedupeKey: "thread-1:msg-owner:owner-intervened",
        envelope: {
          type: "synara.event.v1",
          kind: "owner-intervened",
          threadId,
          projectId: "project-1",
          turnId,
          occurredAt: at,
        },
      },
    ]);
    assertContentFree(events);
    const replay = deriveExternalPushKinds(
      { ...message("msg-owner"), eventId: EventId.makeUnsafe("event-2") } as OrchestrationEvent,
      projection("running"),
    );
    expect(replay.map((event) => event.dedupeKey)).toEqual(events.map((event) => event.dedupeKey));
  });

  it("does not treat the bot's own or non-owner messages as interventions", () => {
    const quiet = [
      message("external:op:message", {}, "external:op:message"),
      message("agent:op:message"),
      message("msg-a", { role: "assistant" }),
      message("msg-b", { dispatchOrigin: "automation" }),
      message("msg-c", { dispatchOrigin: "agent" }),
      message("msg-d", { source: "fork-import" }),
      message("msg-e", { text: "  " }),
      message("msg-f", {}, "agent:op:send"),
    ];
    for (const event of quiet) {
      expect(deriveExternalPushKinds(event, projection("running"))).toEqual([]);
    }
  });

  it("only raises owner-intervened in bot-created threads", () => {
    expect(deriveExternalPushKinds(message("msg-owner"), projection("running", [], false))).toEqual(
      [],
    );
    expect(deriveExternalPushKinds(interrupt("user"), projection("running", [], false))).toEqual(
      [],
    );
  });

  it("emits owner-intervened for a Stop the owner requested", () => {
    const events = deriveExternalPushKinds(interrupt("user"), projection("running"));
    expect(events.map((event) => [event.dedupeKey, event.envelope.kind])).toEqual([
      ["thread-1:event-1:owner-intervened", "owner-intervened"],
    ]);
    assertContentFree(events);
    expect(deriveExternalPushKinds(interrupt(), projection("running"))).toEqual([]);
    expect(deriveExternalPushKinds(interrupt("agent"), projection("running"))).toEqual([]);
    expect(
      deriveExternalPushKinds(interrupt("user", "external:x:interrupt"), projection("running")),
    ).toEqual([]);
  });

  it.each(["approval", "user-input"] as const)(
    "emits owner-intervened when the owner answers a %s request",
    (type) => {
      const events = deriveExternalPushKinds(response(type), projection("running"));
      expect(events).toEqual([
        {
          dedupeKey: "thread-1:req-1:owner-intervened",
          envelope: {
            type: "synara.event.v1",
            kind: "owner-intervened",
            threadId,
            projectId: "project-1",
            requestId: "req-1",
            occurredAt: at,
          },
        },
      ]);
      assertContentFree(events);
      expect(
        deriveExternalPushKinds(response(type, "agent:x:respond"), projection("running")),
      ).toEqual([]);
    },
  );

  it("skips answered requests and non-blocking activities", () => {
    const answered = activity("approval.requested", { requestId: "req-1" });
    expect(deriveExternalPushKinds(answered, projection("running"))).toEqual([]);
    const resolved = activity("approval.resolved", { requestId: "req-1" });
    expect(deriveExternalPushKinds(resolved, projection("running", ["req-1"]))).toEqual([]);
  });
});
