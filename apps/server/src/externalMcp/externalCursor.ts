import { createHmac, timingSafeEqual } from "node:crypto";

import { Effect } from "effect";

import { ToolInputError } from "../agentGateway/toolInput.ts";
import { ServerSecretStore } from "../auth/Services/ServerSecretStore.ts";

export { diagnosticFilterFingerprint as externalFilterFingerprint } from "../agentGateway/diagnosticCursor.ts";

/** Secret store entry for the cursor HMAC key. The key never leaves the secret store. */
export const EXTERNAL_CURSOR_KEY_NAME = "external-mcp-cursor-key";
const EXTERNAL_CURSOR_KEY_BYTES = 32;
const EXTERNAL_CURSOR_VERSION = 1;

export type ExternalCursorPosition = Readonly<Record<string, string | number>>;

export interface ExternalCursor {
  readonly integrationId: string;
  readonly filterFingerprint: string;
  readonly position: ExternalCursorPosition;
}

export const loadExternalCursorKey = Effect.gen(function* () {
  const store = yield* ServerSecretStore;
  return yield* store.getOrCreateRandom(EXTERNAL_CURSOR_KEY_NAME, EXTERNAL_CURSOR_KEY_BYTES);
});

const sign = (key: Uint8Array, payload: string): Buffer =>
  createHmac("sha256", key).update(payload, "utf8").digest();

export function encodeExternalCursor(key: Uint8Array, cursor: ExternalCursor): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: EXTERNAL_CURSOR_VERSION,
      i: cursor.integrationId,
      f: cursor.filterFingerprint,
      p: cursor.position,
    }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(key, payload).toString("base64url")}`;
}

const isPosition = (value: unknown): value is ExternalCursorPosition =>
  typeof value === "object" &&
  value !== null &&
  !Array.isArray(value) &&
  Object.values(value).every(
    (entry) => typeof entry === "string" || (typeof entry === "number" && Number.isFinite(entry)),
  );

/**
 * Verifies the signature first, then requires the cursor to belong to the same integration and
 * filter. Every failure throws the same ToolInputError so a caller learns nothing about why.
 */
export function decodeExternalCursor(
  key: Uint8Array,
  raw: string | undefined,
  integrationId: string,
  filterFingerprint: string,
): ExternalCursor | undefined {
  if (raw === undefined) return undefined;
  const invalid = new ToolInputError('Argument "cursor" is not a valid cursor for this request.');
  const [payload, signature, extra] = raw.split(".");
  if (!payload || !signature || extra !== undefined) throw invalid;
  const expected = sign(key, payload);
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw invalid;
  let value: { v?: unknown; i?: unknown; f?: unknown; p?: unknown };
  try {
    value = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw invalid;
  }
  if (
    value?.v !== EXTERNAL_CURSOR_VERSION ||
    value.i !== integrationId ||
    value.f !== filterFingerprint ||
    !isPosition(value.p)
  ) {
    throw invalid;
  }
  return { integrationId, filterFingerprint, position: value.p };
}
