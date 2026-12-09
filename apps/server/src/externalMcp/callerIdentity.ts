// Verifies the agentes.chat caller statement (`params._meta["chat.agentes/caller"]`):
// an HS256 JWS per ADR 0181. Pure: clock and replay cache are injected.
// Never log the token or the secret.
import { timingSafeEqual } from "node:crypto";

import { ExternalMcpCallerClaims } from "@synara/contracts";
import { Schema } from "effect";

import { signPayload } from "../auth/utils.ts";

export type ExternalMcpCallerStatementError =
  | "missing"
  | "malformed"
  | "bad_signature"
  | "bad_audience"
  | "bad_issuer"
  | "bad_org"
  | "expired"
  | "replayed";

export type ExternalMcpCallerStatementResult =
  | { readonly ok: true; readonly claims: ExternalMcpCallerClaims }
  | { readonly ok: false; readonly error: ExternalMcpCallerStatementError };

export interface JtiCache {
  /** Records `jti` for the cache TTL; returns false when it was already seen within the TTL. */
  readonly remember: (jti: string, nowMs: number) => boolean;
}

const CLOCK_SKEW_SECONDS = 5;
const MAX_LIFETIME_SECONDS = 120;
const JTI_CACHE_MAX_ENTRIES = 10_000;
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+$/;

const decodeClaims = Schema.decodeUnknownSync(ExternalMcpCallerClaims);

export function createJtiCache(ttlMs: number): JtiCache {
  const expiries = new Map<string, number>();
  return {
    remember(jti, nowMs) {
      const seenUntil = expiries.get(jti);
      if (seenUntil !== undefined && seenUntil > nowMs) return false;
      expiries.delete(jti);
      if (expiries.size >= JTI_CACHE_MAX_ENTRIES) {
        for (const [key, until] of expiries) {
          if (until <= nowMs) expiries.delete(key);
        }
      }
      // ponytail: evicts the oldest live jti when 10k are live at once; a flood that large
      // re-opens replay for the evicted ids. Fail closed per caller if that ever matters.
      while (expiries.size >= JTI_CACHE_MAX_ENTRIES) {
        const oldest = expiries.keys().next().value;
        if (oldest === undefined) break;
        expiries.delete(oldest);
      }
      expiries.set(jti, nowMs + ttlMs);
      return true;
    },
  };
}

function parseJsonSegment(segment: string): unknown {
  try {
    return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
  } catch {
    return undefined;
  }
}

function isExactHs256Header(header: unknown): boolean {
  if (typeof header !== "object" || header === null || Array.isArray(header)) return false;
  const keys = Object.keys(header);
  const record = header as Record<string, unknown>;
  return keys.length === 2 && record.alg === "HS256" && record.typ === "JWT";
}

export function verifyExternalMcpCallerStatement(
  token: unknown,
  options: {
    readonly secret: string;
    readonly issuer: string;
    readonly audience: string;
    readonly org: string;
    /** Epoch milliseconds. */
    readonly now: number;
    readonly seenJti: JtiCache;
  },
): ExternalMcpCallerStatementResult {
  if (token === undefined || token === null || token === "") return { ok: false, error: "missing" };
  if (typeof token !== "string") return { ok: false, error: "malformed" };

  const parts = token.split(".");
  if (parts.length !== 3 || !parts.every((part) => BASE64URL_SEGMENT.test(part))) {
    return { ok: false, error: "malformed" };
  }
  const [headerSegment, payloadSegment, signatureSegment] = parts as [string, string, string];
  if (!isExactHs256Header(parseJsonSegment(headerSegment))) {
    return { ok: false, error: "malformed" };
  }

  const expected = Buffer.from(
    signPayload(`${headerSegment}.${payloadSegment}`, Buffer.from(options.secret, "utf8")),
    "utf8",
  );
  const actual = Buffer.from(signatureSegment, "utf8");
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return { ok: false, error: "bad_signature" };
  }

  let claims: ExternalMcpCallerClaims;
  try {
    claims = decodeClaims(parseJsonSegment(payloadSegment));
  } catch {
    return { ok: false, error: "malformed" };
  }

  if (claims.aud !== options.audience.toLowerCase()) return { ok: false, error: "bad_audience" };
  if (claims.iss !== options.issuer) return { ok: false, error: "bad_issuer" };
  if (claims.org !== options.org) return { ok: false, error: "bad_org" };

  const nowSeconds = options.now / 1000;
  if (
    claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS ||
    claims.exp <= claims.iat ||
    claims.iat > nowSeconds + CLOCK_SKEW_SECONDS ||
    claims.exp - claims.iat > MAX_LIFETIME_SECONDS
  ) {
    return { ok: false, error: "expired" };
  }

  if (!options.seenJti.remember(claims.jti, options.now)) return { ok: false, error: "replayed" };
  return { ok: true, claims };
}
