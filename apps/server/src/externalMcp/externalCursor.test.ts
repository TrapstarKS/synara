import { Effect, Layer } from "effect";
import { describe, expect, it } from "vitest";

import { ToolInputError } from "../agentGateway/toolInput.ts";
import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";
import {
  decodeExternalCursor,
  encodeExternalCursor,
  EXTERNAL_CURSOR_KEY_NAME,
  externalFilterFingerprint,
  loadExternalCursorKey,
} from "./externalCursor.ts";

const key = new Uint8Array(32).fill(7);
const fingerprint = externalFilterFingerprint({ projectId: "p1", status: ["b", "a"] });
const cursor = {
  integrationId: "int-a",
  filterFingerprint: fingerprint,
  position: { updatedAt: "2026-12-08T00:00:00.000Z", threadId: "t-1" },
};

describe("externalCursor", () => {
  it("round-trips a valid cursor", () => {
    const raw = encodeExternalCursor(key, cursor);
    expect(decodeExternalCursor(key, raw, "int-a", fingerprint)).toEqual(cursor);
    expect(decodeExternalCursor(key, undefined, "int-a", fingerprint)).toBeUndefined();
  });

  it("rejects a cursor from another integration or filter", () => {
    const raw = encodeExternalCursor(key, cursor);
    expect(() => decodeExternalCursor(key, raw, "int-b", fingerprint)).toThrow(ToolInputError);
    const other = externalFilterFingerprint({ projectId: "p2", status: ["a", "b"] });
    expect(() => decodeExternalCursor(key, raw, "int-a", other)).toThrow(ToolInputError);
  });

  it("rejects tampered, forged and malformed cursors", () => {
    const raw = encodeExternalCursor(key, cursor);
    const [payload, signature] = raw.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ v: 1, i: "int-a", f: fingerprint, p: { threadId: "t-999" } }),
    ).toString("base64url");
    const bad = [
      `${forgedPayload}.${signature}`,
      `${payload}.${Buffer.alloc(32).toString("base64url")}`,
      encodeExternalCursor(new Uint8Array(32).fill(8), cursor),
      Buffer.from(JSON.stringify({ v: 1, i: "int-a", f: fingerprint, p: {} })).toString(
        "base64url",
      ),
      `${raw}.x`,
      "",
    ];
    for (const value of bad) {
      expect(() => decodeExternalCursor(key, value, "int-a", fingerprint)).toThrow(ToolInputError);
    }
  });

  it("loads the key from the secret store under a fixed name", async () => {
    const requests: Array<[string, number]> = [];
    const store = Layer.succeed(ServerSecretStore, {
      get: () => Effect.succeed(null),
      set: () => Effect.void,
      remove: () => Effect.void,
      getOrCreateRandom: (name, bytes) => {
        requests.push([name, bytes]);
        return Effect.succeed(key);
      },
    });
    const loaded = await Effect.runPromise(loadExternalCursorKey.pipe(Effect.provide(store)));
    expect(loaded).toBe(key);
    expect(requests).toEqual([[EXTERNAL_CURSOR_KEY_NAME, 32]]);
  });
});
