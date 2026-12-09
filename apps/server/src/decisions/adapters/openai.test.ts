import type { DecisionSpec } from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import type { DecisionFetch } from "./http.ts";
import { OPENAI_MAX_RESPONSE_BYTES, buildOpenAiRequestBody, resolveWithOpenAi } from "./openai.ts";

// Fake key only; no request leaves the process.
const KEY = "sk-test-key-not-real";
const config = {
  kind: "openai",
  model: "gpt-test",
  pricePerMInput: 1,
  pricePerMOutput: 2,
} as const;

const options = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
];

const SPECS: ReadonlyArray<DecisionSpec> = [
  { type: "single_choice", options, allowOther: true },
  { type: "multi_choice", options, min: 1 },
  { type: "boolean", trueCriteria: "yes", falseCriteria: "no" },
  { type: "scale", levels: 5 },
  { type: "percent" },
  { type: "weighted_split", options },
  { type: "ranking", options },
  { type: "number", min: 0, max: 100, step: 0.5, unit: "ms" },
  {
    type: "structured",
    jsonSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        tags: { type: "array", items: { type: "string", enum: ["x", "y"] } },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
];

const textResponse = (text: string, usage = { input_tokens: 1_000, output_tokens: 500 }) =>
  new Response(
    JSON.stringify({
      model: "gpt-test-2026",
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
      usage,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );

const resolve = (spec: DecisionSpec, fetch: DecisionFetch, key: string | null = KEY) =>
  resolveWithOpenAi({
    config,
    key,
    question: "Which?",
    context: "ctx",
    spec,
    fetch,
    timeoutMs: 10_000,
  });

/** Strict mode: every object closes its properties and requires all of them. */
const assertStrict = (node: unknown, path = "$"): void => {
  if (node === null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((child, index) => assertStrict(child, `${path}[${index}]`));
    return;
  }
  const schema = node as Record<string, unknown>;
  const types = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (types.includes("object") && schema.properties !== undefined) {
    expect(schema.additionalProperties, `${path}.additionalProperties`).toBe(false);
    expect([...(schema.required as string[])].toSorted(), `${path}.required`).toEqual(
      Object.keys(schema.properties as object).toSorted(),
    );
  }
  for (const [key, child] of Object.entries(schema)) assertStrict(child, `${path}.${key}`);
};

/** Never settles until its signal aborts. */
const hanging: DecisionFetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });

describe("buildOpenAiRequestBody", () => {
  it("emits a strict json_schema format for all nine types", () => {
    for (const spec of SPECS) {
      const body = buildOpenAiRequestBody(config, "q", "c", spec);
      expect(body.text.format).toMatchObject({
        type: "json_schema",
        name: "decision",
        strict: true,
      });
      expect(body.max_output_tokens).toBeLessThanOrEqual(1_024);
      assertStrict(body.text.format.schema);
    }
  });
});

describe("resolveWithOpenAi", () => {
  it("posts to /responses and normalizes the answer with its cost", async () => {
    const fetch = vi.fn<DecisionFetch>(async () =>
      textResponse(JSON.stringify({ value: { a: 60, b: 40 }, rationale: " fair " })),
    );
    const outcome = await resolve({ type: "weighted_split", options }, fetch);
    expect(outcome).toEqual({
      ok: true,
      value: {
        value: { type: "weighted_split", weights: { a: 60, b: 40 } },
        rationale: "fair",
        model: "gpt-test-2026",
        // 1,000 in at US$ 1/M + 500 out at US$ 2/M = US$ 0.002.
        costNanoUsd: 2_000_000,
        inputTokens: 1_000,
        outputTokens: 500,
      },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    const body = JSON.parse(init.body as string);
    expect(body.store).toBe(false);
    expect(body.input[1].content).toBe(JSON.stringify({ question: "Which?", context: "ctx" }));
  });

  it("uses a configured base URL and the convenience output_text", async () => {
    const fetch = vi.fn<DecisionFetch>(
      async () =>
        new Response(
          JSON.stringify({ output_text: JSON.stringify({ value: 37.4, rationale: null }) }),
        ),
    );
    const outcome = await resolveWithOpenAi({
      config: { ...config, baseUrl: "https://compatible.example/v1/" },
      key: KEY,
      question: "q",
      spec: { type: "number", min: 0, max: 100, step: 0.5 },
      fetch,
      timeoutMs: 10_000,
    });
    expect(outcome.ok && outcome.value.value).toEqual({ type: "number", value: 37.5 });
    expect(fetch.mock.calls[0]![0]).toBe("https://compatible.example/v1/responses");
  });

  it("returns invalid_answer for an answer outside the schema, keeping its cost", async () => {
    const outcome = await resolve({ type: "single_choice", options }, async () =>
      textResponse(JSON.stringify({ value: "zzz", rationale: null })),
    );
    expect(outcome).toEqual({
      ok: false,
      code: "invalid_answer",
      reason: "invalid_answer",
      costNanoUsd: 2_000_000,
    });
  });

  it("turns a refusal into a failure", async () => {
    const outcome = await resolve(
      { type: "boolean", trueCriteria: "y", falseCriteria: "n" },
      async () =>
        new Response(
          JSON.stringify({
            output: [{ type: "message", content: [{ type: "refusal", refusal: "no" }] }],
          }),
        ),
    );
    expect(outcome).toMatchObject({ ok: false, code: "invalid_answer", reason: "refusal" });
  });

  it("fails clearly without a key and never fetches", async () => {
    const fetch = vi.fn<DecisionFetch>();
    expect(await resolve({ type: "percent" }, fetch, null)).toEqual({
      ok: false,
      code: "resolver_down",
      reason: "missing_key",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("classifies provider errors", async () => {
    const spec: DecisionSpec = { type: "percent" };
    expect(await resolve(spec, async () => new Response("", { status: 401 }))).toMatchObject({
      reason: "invalid_key",
    });
    expect(
      await resolve(
        spec,
        async () => new Response("", { status: 429, headers: { "retry-after": "2" } }),
      ),
    ).toMatchObject({ code: "rate_limited", retryAfterMs: 2_000 });
    expect(await resolve(spec, async () => new Response("", { status: 500 }))).toMatchObject({
      code: "resolver_down",
      reason: "down",
    });
    expect(await resolve(spec, async () => Promise.reject(new Error("offline")))).toMatchObject({
      reason: "down",
    });
  });

  // Ported from the parallel DEC-09 (synara/dec09-openai-responses@3cd51e7b5).
  it("treats an exhausted quota as no credit, not a rate limit", async () => {
    const body = JSON.stringify({
      error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" },
    });
    const outcome = await resolve(
      { type: "percent" },
      async () => new Response(body, { status: 429 }),
    );
    expect(outcome).toEqual({ ok: false, code: "resolver_down", reason: "no_credit" });
  });

  it("fails an incomplete response, keeping its cost", async () => {
    const outcome = await resolve({ type: "percent" }, async () =>
      Response.json({
        status: "incomplete",
        incomplete_details: { reason: "max_output_tokens" },
        output: [
          { type: "message", content: [{ type: "output_text", text: '{"value":4' }] },
        ],
        usage: { input_tokens: 1_000, output_tokens: 500 },
      }),
    );
    expect(outcome).toMatchObject({ ok: false, code: "invalid_answer" });
    expect(!outcome.ok && outcome.costNanoUsd).toBeGreaterThan(0);
  });

  it("refuses a body above 256 KiB", async () => {
    const outcome = await resolve(
      { type: "percent" },
      async () => new Response("x".repeat(OPENAI_MAX_RESPONSE_BYTES + 1)),
    );
    expect(outcome).toMatchObject({ ok: false, code: "invalid_answer" });
  });

  it("times out at the remaining deadline", async () => {
    const outcome = await resolveWithOpenAi({
      config,
      key: KEY,
      question: "q",
      spec: { type: "percent" },
      fetch: hanging,
      timeoutMs: 5,
    });
    expect(outcome).toEqual({ ok: false, code: "timeout", reason: "timeout" });
  });
});
