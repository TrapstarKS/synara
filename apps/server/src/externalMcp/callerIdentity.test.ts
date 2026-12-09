import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { createJtiCache, verifyExternalMcpCallerStatement } from "./callerIdentity.ts";

// Throwaway test-only value; not a real credential.
const SECRET = "test-only-caller-secret-0123456789abcdef";
const NOW_MS = 1_800_000_000_000;
const NOW = NOW_MS / 1000;
const HEADER = { alg: "HS256", typ: "JWT" };

const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");

function sign(
  claims: Record<string, unknown>,
  { header = HEADER as unknown, secret = SECRET } = {},
): string {
  const signingInput = `${encode(header)}.${encode(claims)}`;
  const signature = createHmac("sha256", secret).update(signingInput).digest("base64url");
  return `${signingInput}.${signature}`;
}

const baseClaims = (overrides: Record<string, unknown> = {}) => ({
  iss: "https://bots.example.test",
  aud: "hub.example.test",
  org: "org-1",
  agent: "agent-bcb",
  run: "run-1",
  conn: "conn-1",
  iat: NOW,
  exp: NOW + 60,
  jti: `jti-${Math.random()}`,
  extraFutureClaim: "accepted",
  ...overrides,
});

const verify = (token: unknown, overrides: { now?: number; audience?: string } = {}) =>
  verifyExternalMcpCallerStatement(token, {
    secret: SECRET,
    issuer: "https://bots.example.test",
    audience: overrides.audience ?? "hub.example.test",
    org: "org-1",
    now: overrides.now ?? NOW_MS,
    seenJti: createJtiCache(130_000),
  });

describe("verifyExternalMcpCallerStatement", () => {
  it("accepts a valid statement and returns its claims", () => {
    const result = verify(sign(baseClaims({ jti: "ok-1" })), { audience: "HUB.example.test" });
    expect(result).toMatchObject({ ok: true, claims: { agent: "agent-bcb", jti: "ok-1" } });
  });

  it.each([
    ["missing", undefined],
    ["missing", ""],
    ["malformed", 42],
    ["malformed", "a.b"],
    ["malformed", "a.b.c.d"],
    ["malformed", "a b.c.d"],
    ["malformed", sign(baseClaims(), { header: { alg: "none", typ: "JWT" } })],
    ["malformed", sign(baseClaims(), { header: { alg: "HS512", typ: "JWT" } })],
    ["malformed", sign(baseClaims(), { header: { ...HEADER, kid: "x" } })],
    ["malformed", sign(baseClaims({ agent: "" }))],
    ["malformed", sign(baseClaims({ conn: "  " }))],
    ["bad_signature", sign(baseClaims(), { secret: "another-test-only-secret-0123456789" })],
    ["bad_audience", sign(baseClaims({ aud: "other.example.test" }))],
    ["bad_issuer", sign(baseClaims({ iss: "https://evil.example.test" }))],
    ["bad_org", sign(baseClaims({ org: "org-2" }))],
    ["expired", sign(baseClaims({ iat: NOW - 70, exp: NOW - 6 }))],
    ["expired", sign(baseClaims({ iat: NOW + 6, exp: NOW + 60 }))],
    ["expired", sign(baseClaims({ iat: NOW, exp: NOW + 121 }))],
  ])("rejects with %s", (error, token) => {
    expect(verify(token)).toEqual({ ok: false, error });
  });

  it("rejects a tampered payload with the original signature", () => {
    const [header, , signature] = sign(baseClaims()).split(".");
    const forged = `${header}.${encode(baseClaims({ agent: "agent-admin" }))}.${signature}`;
    expect(verify(forged)).toEqual({ ok: false, error: "bad_signature" });
  });

  it("tolerates 5s of clock skew", () => {
    expect(verify(sign(baseClaims({ iat: NOW - 64, exp: NOW - 4 }))).ok).toBe(true);
    expect(verify(sign(baseClaims({ iat: NOW + 5, exp: NOW + 65 }))).ok).toBe(true);
  });

  it("rejects a replayed jti within the TTL and accepts it after", () => {
    const seenJti = createJtiCache(130_000);
    const token = sign(baseClaims({ jti: "replay-1" }));
    const options = {
      secret: SECRET,
      issuer: "https://bots.example.test",
      audience: "hub.example.test",
      org: "org-1",
      seenJti,
    };
    expect(verifyExternalMcpCallerStatement(token, { ...options, now: NOW_MS }).ok).toBe(true);
    expect(verifyExternalMcpCallerStatement(token, { ...options, now: NOW_MS + 1_000 })).toEqual({
      ok: false,
      error: "replayed",
    });
    expect(seenJti.remember("replay-1", NOW_MS + 130_001)).toBe(true);
  });

  it("keeps the jti cache bounded at 10k entries", () => {
    const cache = createJtiCache(60_000);
    for (let i = 0; i <= 10_000; i++) expect(cache.remember(`j-${i}`, NOW_MS)).toBe(true);
    expect(cache.remember("j-10000", NOW_MS)).toBe(false);
    // The oldest live entry was evicted to make room.
    expect(cache.remember("j-0", NOW_MS)).toBe(true);
  });
});
