/**
 * External MCP push sender (BOT-44): POSTs one outbox item to its destination and applies
 * the response table.
 *
 * - The stored `envelope_json` is the request body. It is serialized once (by the outbox)
 *   and the HMAC-SHA256 signature covers those exact UTF-8 bytes:
 *   `X-Agentes-Signature: sha256=<hex>`, plus `Idempotency-Key: <deliveryId>`.
 * - URL and signing secret come only from the ServerSecretStore. A missing or unusable
 *   credential marks the destination `needs-reconfigure`.
 * - `redirect: "manual"`: a 3xx is never followed (the location could leave the allowlisted
 *   host) and marks the destination `needs-reconfigure`.
 * - Response table: 2xx → item `received`; 401/404/405/3xx → destination
 *   `needs-reconfigure` (item back to `pending`, attempt not counted); 413 → item `failed`
 *   (terminal). Anything else, network errors and timeouts → `retry`: item back to
 *   `pending` with one more attempt.
 * - Backoff (BOT-45): a retried item is due again at `computeNextAttemptAt`: exponential
 *   backoff with full jitter, or the server's `Retry-After` (seconds or HTTP-date) on 429/5xx,
 *   capped so a hostile header cannot park the queue and never past the item's TTL. The
 *   failure that reaches the attempt cap (`PUSH_OUTBOX_MAX_ATTEMPTS`) is terminal (`failed`).
 * - Nothing logs the URL, the secret or the body.
 */
import * as Crypto from "node:crypto";

import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../../auth/Services/ServerSecretStore";
import { ExternalMcpError } from "../Services/ExternalMcpService";
import { pushSigningSecretName, pushUrlSecretName } from "./destinations";
import { PUSH_OUTBOX_MAX_ATTEMPTS } from "./pushOutbox";

export const PUSH_SEND_TIMEOUT_MS = 10_000;
export const PUSH_SIGNATURE_HEADER = "X-Agentes-Signature";
export const PUSH_IDEMPOTENCY_HEADER = "Idempotency-Key";

/** First backoff window; doubles per failed attempt. */
export const PUSH_BACKOFF_BASE_MS = 5_000;
/** Upper bound of the exponential backoff window. */
export const PUSH_BACKOFF_MAX_MS = 60 * 60 * 1000;
/** Upper bound honored for `Retry-After`; longer values are clamped. */
export const PUSH_RETRY_AFTER_MAX_MS = 6 * 60 * 60 * 1000;

/**
 * `Retry-After` as a delay in ms from `now`: delta-seconds or an HTTP-date. Null when absent,
 * malformed, negative or already in the past.
 */
export function parseRetryAfterMs(header: string | null | undefined, now: Date): number | null {
  const value = header?.trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) {
    const seconds = Number(value);
    return Number.isSafeInteger(seconds) ? seconds * 1000 : null;
  }
  // Signed or fractional numbers are not valid delta-seconds, and not dates either.
  if (/^[-+]?[\d.]+$/.test(value)) return null;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return null;
  const delay = at - now.getTime();
  return delay >= 0 ? delay : null;
}

export interface NextAttemptInput {
  /** Failed attempts so far, including the one just made (1-based). */
  readonly attempt: number;
  readonly retryAfterHeader?: string | null;
  readonly now: Date;
  /** Uniform in [0, 1); injected so tests are deterministic. */
  readonly random: () => number;
  readonly baseMs?: number;
  readonly maxBackoffMs?: number;
  readonly maxRetryAfterMs?: number;
}

/**
 * When a failed delivery is due again. A valid `Retry-After` wins (clamped to
 * `maxRetryAfterMs`); otherwise full jitter over `min(maxBackoffMs, baseMs * 2^(attempt-1))`.
 */
export function computeNextAttemptAt(input: NextAttemptInput): Date {
  const baseMs = input.baseMs ?? PUSH_BACKOFF_BASE_MS;
  const maxBackoffMs = input.maxBackoffMs ?? PUSH_BACKOFF_MAX_MS;
  const maxRetryAfterMs = input.maxRetryAfterMs ?? PUSH_RETRY_AFTER_MAX_MS;
  const retryAfterMs = parseRetryAfterMs(input.retryAfterHeader, input.now);
  let delayMs: number;
  if (retryAfterMs !== null) {
    delayMs = Math.min(retryAfterMs, maxRetryAfterMs);
  } else {
    const exponent = Math.min(Math.max(0, Math.floor(input.attempt) - 1), 30);
    const window = Math.min(maxBackoffMs, baseMs * 2 ** exponent);
    const random = Math.min(Math.max(input.random(), 0), 1);
    delayMs = Math.floor(random * window);
  }
  return new Date(input.now.getTime() + delayMs);
}

/** Statuses whose `Retry-After` is honored. */
const honorsRetryAfter = (status: number | null) =>
  status !== null && (status === 429 || (status >= 500 && status < 600));

export type PushResponseClass = "received" | "needs-reconfigure" | "failed" | "retry";

/** Pure response table. `null` status means no HTTP response (network error, timeout). */
export function classifyPushResponse(status: number | null): PushResponseClass {
  if (status === null) return "retry";
  if (status >= 200 && status < 300) return "received";
  if (status >= 300 && status < 400) return "needs-reconfigure";
  if (status === 401 || status === 404 || status === 405) return "needs-reconfigure";
  if (status === 413) return "failed";
  return "retry";
}

/** `sha256=<hex>` HMAC of the exact body bytes. */
export function signPushBody(secret: string | Uint8Array, body: Uint8Array): string {
  return `sha256=${Crypto.createHmac("sha256", secret).update(body).digest("hex")}`;
}

export interface PushSendItem {
  readonly deliveryId: string;
  readonly destinationId: string;
  /** Stored `synara.event.v1` envelope, sent verbatim. */
  readonly envelopeJson: string;
}

export interface PushSendResult {
  readonly outcome: PushResponseClass;
  /** HTTP status, or null when no response arrived. */
  readonly status: number | null;
  /** Set when the item went back to `pending`: when it is due again. */
  readonly nextAttemptAt?: string;
}

export interface PushSenderShape {
  readonly send: (item: PushSendItem) => Effect.Effect<PushSendResult, ExternalMcpError>;
}

export class PushSender extends ServiceMap.Service<PushSender, PushSenderShape>()(
  "synara/externalMcp/push/PushSender",
) {}

export interface PushSenderDeps {
  readonly secretStore: Pick<ServerSecretStoreShape, "get">;
  readonly fetch?: typeof globalThis.fetch;
  readonly timeoutMs?: number;
  readonly now?: () => Date;
  /** Tests only: accept `http:` on a loopback host so a local server can stand in. */
  readonly allowLoopbackHttp?: boolean;
  /** Jitter source; defaults to `Math.random`. */
  readonly random?: () => number;
  readonly maxAttempts?: number;
  readonly backoffBaseMs?: number;
  readonly backoffMaxMs?: number;
  readonly retryAfterMaxMs?: number;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();

function readUrl(bytes: Uint8Array | null, allowLoopbackHttp: boolean): URL | null {
  if (!bytes) return null;
  let url: URL;
  try {
    url = new URL(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (url.username || url.password || url.hash) return null;
  if (url.protocol === "https:") return url;
  if (allowLoopbackHttp && url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname)) {
    return url;
  }
  return null;
}

export const makePushSender = (deps: PushSenderDeps) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    const timeoutMs = deps.timeoutMs ?? PUSH_SEND_TIMEOUT_MS;
    const now = deps.now ?? (() => new Date());
    const allowLoopbackHttp = deps.allowLoopbackHttp ?? false;
    const random = deps.random ?? Math.random;
    const maxAttempts = Math.max(1, deps.maxAttempts ?? PUSH_OUTBOX_MAX_ATTEMPTS);

    const storageError = (cause: unknown) =>
      new ExternalMcpError({
        code: "repository_error",
        message: "Could not update the push outbox.",
        status: 500,
        cause,
      });

    const markNeedsReconfigure = (item: PushSendItem, timestamp: string) =>
      sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`UPDATE external_mcp_push_destinations
            SET status = 'needs-reconfigure', updated_at = ${timestamp}
            WHERE destination_id = ${item.destinationId}`;
          // The item waits for reconfiguration; this is not a delivery attempt.
          yield* sql`UPDATE external_mcp_push_outbox
            SET state = 'pending', lease_until = NULL, claim_owner = NULL,
              updated_at = ${timestamp}
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
        }),
      );

    /**
     * Counts the failed attempt and reschedules it, or makes it terminal at the attempt cap.
     * The next attempt never goes past `expires_at`; such a row is left to TTL maintenance.
     */
    const applyRetry = (item: PushSendItem, at: Date, retryAfterHeader: string | null) =>
      sql.withTransaction(
        Effect.gen(function* () {
          const timestamp = at.toISOString();
          const [row] = yield* sql<{ readonly attempts: number; readonly expiresAt: string }>`
            SELECT attempts, expires_at AS "expiresAt" FROM external_mcp_push_outbox
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
          if (!row) return { outcome: "retry" } as const;
          const attempt = row.attempts + 1;
          if (attempt >= maxAttempts) {
            yield* sql`UPDATE external_mcp_push_outbox
              SET state = 'failed', attempts = attempts + 1, lease_until = NULL,
                claim_owner = NULL, updated_at = ${timestamp}
              WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
            return { outcome: "failed" } as const;
          }
          const computed = computeNextAttemptAt({
            attempt,
            retryAfterHeader,
            now: at,
            random,
            ...(deps.backoffBaseMs === undefined ? {} : { baseMs: deps.backoffBaseMs }),
            ...(deps.backoffMaxMs === undefined ? {} : { maxBackoffMs: deps.backoffMaxMs }),
            ...(deps.retryAfterMaxMs === undefined
              ? {}
              : { maxRetryAfterMs: deps.retryAfterMaxMs }),
          }).toISOString();
          const nextAttemptAt = computed < row.expiresAt ? computed : row.expiresAt;
          yield* sql`UPDATE external_mcp_push_outbox
            SET state = 'pending', attempts = attempts + 1, next_attempt_at = ${nextAttemptAt},
              lease_until = NULL, claim_owner = NULL, updated_at = ${timestamp}
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
          return { outcome: "retry", nextAttemptAt } as const;
        }),
      );

    const apply = (item: PushSendItem, outcome: Exclude<PushResponseClass, "retry">) => {
      const timestamp = now().toISOString();
      switch (outcome) {
        case "received":
          return sql`UPDATE external_mcp_push_outbox
            SET state = 'received', attempts = attempts + 1, lease_until = NULL,
              claim_owner = NULL, updated_at = ${timestamp}
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
        case "failed":
          return sql`UPDATE external_mcp_push_outbox
            SET state = 'failed', attempts = attempts + 1, lease_until = NULL,
              claim_owner = NULL, updated_at = ${timestamp}
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
        case "needs-reconfigure":
          return markNeedsReconfigure(item, timestamp);
      }
    };

    const post = (url: URL, secret: Uint8Array, item: PushSendItem) =>
      Effect.promise(
        async (): Promise<{
          readonly status: number | null;
          readonly retryAfter: string | null;
        }> => {
          const body = encoder.encode(item.envelopeJson);
          try {
            const response = await fetchImpl(url, {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                [PUSH_SIGNATURE_HEADER]: signPushBody(secret, body),
                [PUSH_IDEMPOTENCY_HEADER]: item.deliveryId,
              },
              body,
              redirect: "manual",
              signal: AbortSignal.timeout(timeoutMs),
            });
            // The response body is never read or logged.
            await response.body?.cancel().catch(() => undefined);
            // An opaque-redirect response (fetch spec) reports status 0: treat it as a 3xx.
            return {
              status: response.status === 0 ? 302 : response.status,
              retryAfter: response.headers.get("Retry-After"),
            };
          } catch {
            // Network error or timeout. The cause may embed the URL, so it is dropped.
            return { status: null, retryAfter: null };
          }
        },
      );

    const send: PushSenderShape["send"] = (item) =>
      Effect.gen(function* () {
        const [urlBytes, secret] = yield* Effect.all([
          deps.secretStore.get(pushUrlSecretName(item.destinationId)),
          deps.secretStore.get(pushSigningSecretName(item.destinationId)),
        ]).pipe(
          Effect.mapError(
            (cause) =>
              new ExternalMcpError({
                code: "secret_store_error",
                message: "Could not read the push destination credentials.",
                status: 500,
                cause,
              }),
          ),
        );
        const url = readUrl(urlBytes, allowLoopbackHttp);
        const response =
          url && secret && secret.length > 0 ? yield* post(url, secret, item) : undefined;
        let result: PushSendResult;
        if (response === undefined) {
          yield* apply(item, "needs-reconfigure").pipe(Effect.mapError(storageError));
          result = { outcome: "needs-reconfigure", status: null };
        } else {
          const { status } = response;
          const outcome = classifyPushResponse(status);
          if (outcome === "retry") {
            const retry = yield* applyRetry(
              item,
              now(),
              honorsRetryAfter(status) ? response.retryAfter : null,
            ).pipe(Effect.mapError(storageError));
            result =
              retry.outcome === "retry" && retry.nextAttemptAt !== undefined
                ? { outcome: "retry", status, nextAttemptAt: retry.nextAttemptAt }
                : { outcome: retry.outcome, status };
          } else {
            result = { outcome, status };
            yield* apply(item, outcome).pipe(Effect.mapError(storageError));
          }
        }
        if (result.outcome !== "received") {
          yield* Effect.logWarning("external MCP push delivery not received", {
            destinationId: item.destinationId,
            deliveryId: item.deliveryId,
            outcome: result.outcome,
            status: result.status,
          });
        }
        return result;
      });

    return { send } satisfies PushSenderShape;
  });

export const PushSenderLive = Layer.effect(
  PushSender,
  Effect.gen(function* () {
    const secretStore = yield* ServerSecretStore;
    return yield* makePushSender({ secretStore });
  }),
);
