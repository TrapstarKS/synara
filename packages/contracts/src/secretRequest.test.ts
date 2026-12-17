import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  SECRET_REQUEST_VALUE_MAX_BYTES,
  SecretRequest,
  SecretRequestFulfillInput,
  SecretRequestStreamEvent,
} from "./secretRequest";

const FAKE_VALUE = "fake-secret-for-tests";

const request = {
  id: "secret-request-1",
  threadId: "thread-1",
  label: "API token",
  reason: "Deploy needs it",
  expiresAt: "2026-12-08T12:00:00.000Z",
  status: "pending",
};

describe("SecretRequest contract", () => {
  it("has no value field on the request or its stream events", () => {
    expect(Object.keys(SecretRequest.fields)).not.toContain("value");
    const decoded = Schema.decodeUnknownSync(SecretRequestStreamEvent)({
      type: "secretRequest.updated",
      request: { ...request, value: FAKE_VALUE },
    });
    expect(JSON.stringify(decoded)).not.toContain(FAKE_VALUE);
  });

  it("fulfill accepts a value up to the byte limit and rejects one over it", () => {
    const isFulfill = Schema.is(SecretRequestFulfillInput);
    const id = request.id;
    expect(isFulfill({ id, value: FAKE_VALUE })).toBe(false);
    expect(isFulfill({ id, delivery: "secretRef", value: FAKE_VALUE })).toBe(true);
    expect(isFulfill({ id, delivery: "file", value: FAKE_VALUE })).toBe(true);
    expect(
      isFulfill({ id, delivery: "file", value: "x".repeat(SECRET_REQUEST_VALUE_MAX_BYTES) }),
    ).toBe(true);
    expect(
      isFulfill({ id, delivery: "file", value: "x".repeat(SECRET_REQUEST_VALUE_MAX_BYTES + 1) }),
    ).toBe(false);
    // Multi-byte characters count in bytes, not UTF-16 units.
    expect(
      isFulfill({
        id,
        delivery: "file",
        value: "é".repeat(SECRET_REQUEST_VALUE_MAX_BYTES / 2 + 1),
      }),
    ).toBe(false);
    expect(isFulfill({ id, delivery: "file", value: "" })).toBe(false);
  });

  it("rejects unknown statuses", () => {
    expect(Schema.is(SecretRequest)({ ...request, status: "revealed" })).toBe(false);
  });
});
