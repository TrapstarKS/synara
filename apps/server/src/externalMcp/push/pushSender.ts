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
 *   `pending` with one more attempt. Backoff and Retry-After are BOT-45.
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

export const PUSH_SEND_TIMEOUT_MS = 10_000;
export const PUSH_SIGNATURE_HEADER = "X-Agentes-Signature";
export const PUSH_IDEMPOTENCY_HEADER = "Idempotency-Key";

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

    const apply = (item: PushSendItem, outcome: PushResponseClass) => {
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
        case "retry":
          return sql`UPDATE external_mcp_push_outbox
            SET state = 'pending', attempts = attempts + 1, lease_until = NULL,
              claim_owner = NULL, updated_at = ${timestamp}
            WHERE delivery_id = ${item.deliveryId} AND state IN ('pending', 'sending')`;
        case "needs-reconfigure":
          return markNeedsReconfigure(item, timestamp);
      }
    };

    const post = (url: URL, secret: Uint8Array, item: PushSendItem) =>
      Effect.promise(async (): Promise<number | null> => {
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
          return response.status === 0 ? 302 : response.status;
        } catch {
          // Network error or timeout. The cause may embed the URL, so it is dropped.
          return null;
        }
      });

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
        const status =
          url && secret && secret.length > 0 ? yield* post(url, secret, item) : undefined;
        const result: PushSendResult =
          status === undefined
            ? { outcome: "needs-reconfigure", status: null }
            : { outcome: classifyPushResponse(status), status };
        yield* apply(item, result.outcome).pipe(Effect.mapError(storageError));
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
