import { describe, expect, it } from "vitest";
import { Schema } from "effect";

import {
  ExternalMcpAckInput,
  ExternalMcpPushEnvelope,
  ExternalMcpPushKind,
} from "./externalMcpPush";

const decodeEnvelope = Schema.decodeUnknownSync(ExternalMcpPushEnvelope);
const decodeAck = Schema.decodeUnknownSync(ExternalMcpAckInput);

const envelope = {
  type: "synara.event.v1",
  deliveryId: "delivery-1",
  kind: "turn-completed",
  threadId: "thread-1",
  projectId: "project-1",
  turnId: "turn-1",
  occurredAt: "2026-12-08T00:00:00.000Z",
};

describe("ExternalMcpPushEnvelope", () => {
  it("accepts a metadata-only envelope, with and without optional ids", () => {
    expect(decodeEnvelope(envelope)).toEqual(envelope);
    const { turnId: _turnId, ...blocked } = envelope;
    expect(decodeEnvelope({ ...blocked, kind: "blocked", requestId: "req-1" }).requestId).toBe(
      "req-1",
    );
  });

  it.each(["title", "text", "path", "stopReason"])("rejects content field %s", (field) => {
    expect(() => decodeEnvelope({ ...envelope, [field]: "secret" })).toThrow();
  });

  it("rejects another type and unknown kinds", () => {
    expect(() => decodeEnvelope({ ...envelope, type: "synara.event.v2" })).toThrow();
    expect(() => Schema.decodeUnknownSync(ExternalMcpPushKind)("turn-started")).toThrow();
  });
});

const ids = (n: number) => Array.from({ length: n }, (_, i) => `delivery-${i}`);

describe("ExternalMcpAckInput", () => {
  it("accepts 1 to 100 delivery ids", () => {
    expect(decodeAck({ deliveryIds: ids(1) }).deliveryIds).toHaveLength(1);
    expect(decodeAck({ deliveryIds: ids(100) }).deliveryIds).toHaveLength(100);
  });

  it("rejects empty, oversized and extra-field acks", () => {
    expect(() => decodeAck({ deliveryIds: [] })).toThrow();
    expect(() => decodeAck({ deliveryIds: ids(101) })).toThrow();
    expect(() => decodeAck({ deliveryIds: ids(1), note: "x" })).toThrow();
  });
});
