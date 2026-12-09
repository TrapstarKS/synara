import { createHmac } from "node:crypto";

import type { DecisionId, ProjectId } from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  CUSTOM_HTTP_MAX_RESPONSE_BYTES,
  type CustomHttpFetch,
  resolveWithCustomHttp,
  signCustomHttpBody,
  type CustomHttpDecisionRequest,
} from "./customHttp.ts";

// Fake values only.
const SECRET = "test-secret-not-real";
const NOW = 1_700_000_000_000;

const request: CustomHttpDecisionRequest = {
  decisionId: "dec-1" as DecisionId,
  projectId: "proj-1" as ProjectId,
  question: "Which map?",
  spec: {
    type: "single_choice",
    options: [
      { id: "a", label: "A" },
      { id: "b", label: "B" },
    ],
  },
  deadlineAt: "2026-12-08T00:00:10.000Z",
};

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

const resolve = (fetch: CustomHttpFetch, url = "https://decide.example/hook") =>
  resolveWithCustomHttp({ url, secret: SECRET, request, fetch, now: () => NOW });

describe("signCustomHttpBody", () => {
  it("matches a fixed HMAC-SHA256 vector", () => {
    // printf '%s' '1700000000.{"a":1}' | openssl dgst -sha256 -hmac 'test-secret-not-real'
    expect(signCustomHttpBody(SECRET, "1700000000", '{"a":1}')).toBe(
      "v1=3307475b1ef4b098ceaabe53b07e4f1a3f3fbba6641dfeb6d0d62206f0bf05d4",
    );
  });
});

describe("resolveWithCustomHttp", () => {
  it("posts a signed body and normalizes the answer", async () => {
    const fetch = vi.fn<CustomHttpFetch>(async () =>
      json({ value: "b", probabilities: { a: 0.2, b: 0.8 }, confidence: 0.8, rationale: " ok " }),
    );
    const outcome = await resolve(fetch);
    expect(outcome).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "b" },
        probabilities: { a: 0.2, b: 0.8 },
        confidence: 0.8,
        rationale: "ok",
      },
    });

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://decide.example/hook");
    expect(init?.redirect).toBe("manual");
    const headers = init?.headers as Record<string, string>;
    const body = init?.body as string;
    expect(headers["x-synara-decision-id"]).toBe("dec-1");
    expect(headers["x-synara-timestamp"]).toBe("1700000000");
    expect(headers["x-synara-signature"]).toBe(
      `v1=${createHmac("sha256", SECRET).update(`1700000000.${body}`).digest("hex")}`,
    );
    expect(JSON.parse(body)).toMatchObject({
      decisionId: "dec-1",
      projectId: "proj-1",
      type: "single_choice",
      question: "Which map?",
      context: null,
      spec: request.spec,
      responseSchema: { type: "string", enum: ["a", "b"] },
      deadlineAt: request.deadlineAt,
    });
    expect(body).not.toContain(SECRET);
  });

  it("refuses a redirect without following it", async () => {
    const fetch = vi.fn<CustomHttpFetch>(
      async () => new Response(null, { status: 302, headers: { location: "https://evil/" } }),
    );
    expect(await resolve(fetch)).toEqual({ ok: false, code: "resolver_down" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses a 65 KiB response as invalid_answer", async () => {
    const padding = "x".repeat(65 * 1024);
    const fetch = vi.fn<CustomHttpFetch>(
      async () => new Response(`{"value":"a","rationale":"${padding}"}`, { status: 200 }),
    );
    expect(await resolve(fetch)).toEqual({ ok: false, code: "invalid_answer" });
    expect(65 * 1024).toBeGreaterThan(CUSTOM_HTTP_MAX_RESPONSE_BYTES);
  });

  it("refuses an oversized declared content-length", async () => {
    const fetch = vi.fn<CustomHttpFetch>(
      async () =>
        new Response('{"value":"a"}', {
          status: 200,
          headers: { "content-length": String(CUSTOM_HTTP_MAX_RESPONSE_BYTES + 1) },
        }),
    );
    expect(await resolve(fetch)).toEqual({ ok: false, code: "invalid_answer" });
  });

  it("retries once on 5xx with the same decision id and signature", async () => {
    const fetch = vi
      .fn<CustomHttpFetch>()
      .mockResolvedValueOnce(new Response("down", { status: 503 }))
      .mockResolvedValueOnce(json({ value: "a" }));
    expect(await resolve(fetch)).toEqual({
      ok: true,
      value: { value: { type: "single_choice", optionId: "a" } },
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1]![1]).toEqual(fetch.mock.calls[0]![1]);
  });

  it("retries once on a network error, then gives up", async () => {
    const fetch = vi.fn<CustomHttpFetch>(async () => {
      throw new TypeError("fetch failed");
    });
    expect(await resolve(fetch)).toEqual({ ok: false, code: "resolver_down" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not retry a 4xx", async () => {
    const fetch = vi.fn<CustomHttpFetch>(async () => new Response("", { status: 429 }));
    expect(await resolve(fetch)).toEqual({ ok: false, code: "rate_limited" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["not json", "nope"],
    ["missing value", "{}"],
    ["unknown option", '{"value":"z"}'],
    ["bad confidence", '{"value":"a","confidence":2}'],
    ["bad probabilities", '{"value":"a","probabilities":{"a":"high"}}'],
  ])("returns invalid_answer for %s", async (_label, text) => {
    const fetch = vi.fn<CustomHttpFetch>(async () => new Response(text, { status: 200 }));
    expect(await resolve(fetch)).toEqual({ ok: false, code: "invalid_answer" });
  });

  it("times out on a hung endpoint", async () => {
    const fetch = vi.fn<CustomHttpFetch>(
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason)),
        ),
    );
    const outcome = await resolveWithCustomHttp({
      url: "https://decide.example/hook",
      secret: SECRET,
      request,
      fetch,
      timeoutMs: 20,
    });
    expect(outcome).toEqual({ ok: false, code: "timeout" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["http off loopback", "http://decide.example/hook", false],
    ["credentials in url", "https://user:pass@decide.example/hook", false],
    ["http on loopback", "http://127.0.0.1:8080/hook", true],
  ])("url policy: %s", async (_label, url, allowed) => {
    const fetch = vi.fn<CustomHttpFetch>(async () => json({ value: "a" }));
    const outcome = await resolve(fetch, url);
    expect(outcome.ok).toBe(allowed);
    expect(fetch).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });
});
