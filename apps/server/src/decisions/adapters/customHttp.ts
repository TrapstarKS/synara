import { createHmac } from "node:crypto";

import {
  DecisionConfidence,
  DecisionResolverConfig,
  DecisionResult,
  type DecisionContext,
  type DecisionErrorCode,
  type DecisionId,
  type DecisionSpec,
  type DecisionValue,
  type ProjectId,
} from "@synara/contracts";
import { valueJsonSchemaOf } from "@synara/shared/decisions/decisionSchema";
import {
  DECISION_RATIONALE_MAX_CHARS,
  decisionFail,
  decisionOk,
  normalizeAnswer,
  type DecisionOutcome,
} from "@synara/shared/decisions/normalize";
import { Option, Schema } from "effect";

/**
 * Custom HTTP decision resolver: the owner's own decision endpoint.
 *
 * Request: `POST <url>` with JSON
 * `{ decisionId, projectId, type, question, context, spec, responseSchema, deadlineAt }`
 * and the headers
 * - `X-Synara-Decision-Id: <decisionId>`
 * - `X-Synara-Timestamp: <unix seconds>`
 * - `X-Synara-Signature: v1=<hex HMAC-SHA256(secret, timestamp + "." + body)>`
 *
 * Response: `200` with JSON `{ value, probabilities?, confidence?, rationale? }`,
 * where `value` follows `responseSchema` (`valueJsonSchemaOf(spec)`).
 *
 * The endpoint MUST be idempotent on `decisionId`: a network error or a 5xx is
 * retried once with the same body, decision id and signature, so the endpoint
 * may see the same decision twice and must answer it the same way.
 *
 * Only `https` is accepted, except plain `http` on loopback. Redirects are
 * refused, the response body is capped at 64 KiB and the call times out after
 * 10 s by default. The answer is untrusted data: anything that does not fit
 * the spec is `invalid_answer`, and the body is never logged or returned.
 */

export const CUSTOM_HTTP_MAX_RESPONSE_BYTES = 64 * 1024;
export const CUSTOM_HTTP_DEFAULT_TIMEOUT_MS = 10_000;

export interface CustomHttpDecisionRequest {
  readonly decisionId: DecisionId;
  readonly projectId: ProjectId;
  readonly question: string;
  readonly context?: DecisionContext;
  readonly spec: DecisionSpec;
  readonly deadlineAt: string;
}

export interface CustomHttpDecisionAnswer {
  readonly value: DecisionValue;
  readonly probabilities?: DecisionResult["probabilities"];
  readonly confidence?: number;
  readonly rationale?: string;
}

export type CustomHttpFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface ResolveWithCustomHttpInput {
  readonly url: string;
  /** From `ServerSecretStore` (`decision-resolver/<resolverId>`). Never logged. */
  readonly secret: string;
  readonly request: CustomHttpDecisionRequest;
  readonly fetch?: CustomHttpFetch;
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

export const signCustomHttpBody = (secret: string, timestamp: string, body: string): string =>
  `v1=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;

const isCustomHttpConfig = Schema.is(DecisionResolverConfig);
const decodeProbabilities = Schema.decodeUnknownOption(DecisionResult.fields.probabilities);
const decodeConfidence = Schema.decodeUnknownOption(DecisionConfidence);

class TooLarge extends Error {}

const readCapped = async (response: Response): Promise<string> => {
  const declared = Number(response.headers.get("content-length"));
  if (declared > CUSTOM_HTTP_MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw new TooLarge();
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > CUSTOM_HTTP_MAX_RESPONSE_BYTES) {
      await reader.cancel();
      throw new TooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
};

const parseAnswer = (
  spec: DecisionSpec,
  text: string,
): DecisionOutcome<CustomHttpDecisionAnswer> => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return decisionFail("invalid_answer");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) || !("value" in raw)) {
    return decisionFail("invalid_answer");
  }
  const body = raw as Record<string, unknown>;
  const value = normalizeAnswer(spec, body.value);
  if (!value.ok) return value;
  const answer: {
    value: DecisionValue;
    probabilities?: DecisionResult["probabilities"];
    confidence?: number;
    rationale?: string;
  } = { value: value.value };
  if (body.probabilities !== undefined) {
    const probabilities = decodeProbabilities(body.probabilities);
    if (Option.isNone(probabilities)) return decisionFail("invalid_answer");
    answer.probabilities = probabilities.value;
  }
  if (body.confidence !== undefined) {
    const confidence = decodeConfidence(body.confidence);
    if (Option.isNone(confidence)) return decisionFail("invalid_answer");
    answer.confidence = confidence.value;
  }
  if (typeof body.rationale === "string") {
    const rationale = body.rationale.trim().slice(0, DECISION_RATIONALE_MAX_CHARS);
    if (rationale) answer.rationale = rationale;
  }
  return decisionOk(answer);
};

type Attempt =
  | { readonly kind: "done"; readonly outcome: DecisionOutcome<CustomHttpDecisionAnswer> }
  | { readonly kind: "retryable"; readonly code: DecisionErrorCode };

export const resolveWithCustomHttp = async ({
  url,
  secret,
  request,
  fetch = globalThis.fetch as CustomHttpFetch,
  timeoutMs = CUSTOM_HTTP_DEFAULT_TIMEOUT_MS,
  now = Date.now,
}: ResolveWithCustomHttpInput): Promise<DecisionOutcome<CustomHttpDecisionAnswer>> => {
  // Same rule as the stored config: https, or http on loopback, no credentials.
  if (!isCustomHttpConfig({ kind: "custom-http", url })) return decisionFail("resolver_down");

  const body = JSON.stringify({
    decisionId: request.decisionId,
    projectId: request.projectId,
    type: request.spec.type,
    question: request.question,
    context: request.context ?? null,
    spec: request.spec,
    responseSchema: valueJsonSchemaOf(request.spec),
    deadlineAt: request.deadlineAt,
  });
  const timestamp = String(Math.floor(now() / 1000));
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
    "x-synara-decision-id": request.decisionId,
    "x-synara-timestamp": timestamp,
    "x-synara-signature": signCustomHttpBody(secret, timestamp, body),
  };
  // One deadline for both attempts.
  const signal = AbortSignal.timeout(timeoutMs);

  const attempt = async (): Promise<Attempt> => {
    let response: Response;
    try {
      response = await fetch(url, { method: "POST", headers, body, redirect: "manual", signal });
    } catch {
      return signal.aborted
        ? { kind: "done", outcome: decisionFail("timeout") }
        : { kind: "retryable", code: "resolver_down" };
    }
    if (response.status >= 500) {
      await response.body?.cancel().catch(() => undefined);
      return { kind: "retryable", code: "resolver_down" };
    }
    if (!response.ok) {
      // Redirects (3xx, or an opaque redirect with status 0) and 4xx are final.
      await response.body?.cancel().catch(() => undefined);
      return {
        kind: "done",
        outcome: decisionFail(response.status === 429 ? "rate_limited" : "resolver_down"),
      };
    }
    try {
      return { kind: "done", outcome: parseAnswer(request.spec, await readCapped(response)) };
    } catch (error) {
      if (error instanceof TooLarge)
        return { kind: "done", outcome: decisionFail("invalid_answer") };
      return {
        kind: "done",
        outcome: decisionFail(signal.aborted ? "timeout" : "resolver_down"),
      };
    }
  };

  const first = await attempt();
  if (first.kind === "done") return first.outcome;
  if (signal.aborted) return decisionFail("timeout");
  const second = await attempt();
  return second.kind === "done" ? second.outcome : decisionFail(second.code);
};
