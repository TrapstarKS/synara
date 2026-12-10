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
        output: [{ type: "message", content: [{ type: "output_text", text: '{"value":4' }] }],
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

const reply = (answers: unknown, extra: Record<string, unknown> = {}) =>
  new Response(
    JSON.stringify({
      model: "gpt-6-luna",
      answers,
      usage: {
        input_tokens: 1_000_000,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 1_000_000,
      },
      ...extra,
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
const choiceReply = (probabilities: ReadonlyArray<[string, number]>, choice: string) => ({
  type: "choice",
  name: "decision",
  choice,
  confidence: 0.8,
  probabilities: probabilities.map(([value, probability]) => ({ value, probability })),
});
const bodyOf = (fetch: ReturnType<typeof vi.fn<DecisionFetch>>) =>
  JSON.parse(fetch.mock.calls[0]![1].body as string) as Record<string, any>;

const predicate = (name: string, probability: number) => ({
  type: "predicate",
  name,
  probability,
});
const score = (levels: number, hot: number) => ({
  type: "score",
  name: "decision",
  score: hot,
  confidence: 0.6,
  probabilities: Array.from({ length: levels }, (_, value) => ({
    value,
    label: `L${value}`,
    probability: value === hot ? 0.7 : 0.3 / (levels - 1),
  })),
});

// OpenAI Decisions API: POST /v1/decisions with typed predicate, choice and score questions.
describe("resolveWithOpenAi on the Decisions API", () => {
  const decisions = {
    kind: "openai",
    api: "decisions",
    model: "gpt-6-luna",
    pricePerMInput: 0.1,
    pricePerMOutput: 0,
  } as const;
  const three = [...options, { id: "c", label: "C" }];

  const run = (
    spec: DecisionSpec,
    fetch: DecisionFetch,
    overrides: Partial<Parameters<typeof resolveWithOpenAi>[0]> = {},
  ) =>
    resolveWithOpenAi({
      config: decisions,
      key: KEY,
      question: "Which?",
      context: "ctx",
      spec,
      fetch,
      timeoutMs: 10_000,
      ...overrides,
    });
  it("posts model, input and typed questions to /decisions and decodes a choice", async () => {
    const fetch = vi.fn<DecisionFetch>(async () =>
      reply([
        choiceReply(
          [
            ["a", 0.1],
            ["b", 0.7],
            ["c", 0.2],
          ],
          "b",
        ),
      ]),
    );
    const outcome = await run({ type: "single_choice", options: three }, fetch);
    expect(outcome).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "b" },
        probabilities: { a: 0.1, b: 0.7, c: 0.2 },
        confidence: 0.8,
        model: "gpt-6-luna",
        // 1M input tokens at US$ 0.10/M; output is not charged.
        costNanoUsd: 100_000_000,
        inputTokens: 1_000_000,
        outputTokens: 0,
      },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://api.openai.com/v1/decisions");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${KEY}`);
    expect(init.redirect).toBe("error");
    const body = bodyOf(fetch);
    expect(Object.keys(body).toSorted()).toEqual(["input", "model", "questions"]);
    expect(body.model).toBe("gpt-6-luna");
    expect(JSON.parse(body.input)).toEqual({ question: "Which?", context: "ctx" });
    expect(body.questions).toHaveLength(1);
    expect(body.questions[0]).toMatchObject({ type: "choice", name: "decision" });
    expect(body.questions[0].choices.map((c: { value: string }) => c.value)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("honours the base URL override", async () => {
    const fetch = vi.fn<DecisionFetch>(async () =>
      reply([
        choiceReply(
          [
            ["a", 0.6],
            ["b", 0.4],
          ],
          "a",
        ),
      ]),
    );
    await run({ type: "single_choice", options }, fetch, {
      config: { ...decisions, baseUrl: "https://gateway.test/v1/" },
    });
    expect(fetch.mock.calls[0]![0]).toBe("https://gateway.test/v1/decisions");
  });

  it("reads split, ranking, boolean, percent, multi, scale and number", async () => {
    const probs: Array<[string, number]> = [
      ["a", 0.5],
      ["b", 0.3],
      ["c", 0.2],
    ];
    const cases: Array<[DecisionSpec, unknown[], unknown]> = [
      [
        { type: "weighted_split", options: three },
        [choiceReply(probs, "a")],
        { type: "weighted_split", weights: { a: 50, b: 30, c: 20 } },
      ],
      [
        { type: "ranking", options: three },
        [choiceReply(probs, "a")],
        { type: "ranking", order: ["a", "b", "c"] },
      ],
      [
        { type: "boolean", trueCriteria: "yes", falseCriteria: "no" },
        [predicate("decision", 0.9)],
        { type: "boolean", value: true },
      ],
      [{ type: "percent" }, [predicate("decision", 0.42)], { type: "percent", value: 42 }],
      [
        { type: "multi_choice", options },
        [predicate("option:a", 0.9), predicate("option:b", 0.1)],
        { type: "multi_choice", optionIds: ["a"] },
      ],
      [{ type: "scale", levels: 5 }, [score(5, 3)], { type: "scale", level: 4 }],
      [{ type: "number", min: 0, max: 8, step: 1 }, [score(9, 8)], { type: "number", value: 8 }],
    ];
    for (const [spec, answers, value] of cases) {
      const outcome = await run(spec, async () => reply(answers));
      expect(outcome, spec.type).toMatchObject({ ok: true, value: { value } });
    }
  });

  it("asks one predicate per option and folds boolean criteria into the instructions", async () => {
    const fetch = vi.fn<DecisionFetch>(async () => reply([]));
    await run({ type: "multi_choice", options }, fetch);
    expect(
      bodyOf(fetch).questions.map((q: { type: string; name: string }) => [q.type, q.name]),
    ).toEqual([
      ["predicate", "option:a"],
      ["predicate", "option:b"],
    ]);
    const second = vi.fn<DecisionFetch>(async () => reply([]));
    await run({ type: "boolean", trueCriteria: "ships today", falseCriteria: "waits" }, second);
    const [question] = bodyOf(second).questions;
    expect(question.type).toBe("predicate");
    expect(question.instructions).toContain("ships today");
    expect(question.instructions).toContain("waits");
  });

  it("refuses structured, and a score over 10 levels, before any fetch", async () => {
    const fetch = vi.fn<DecisionFetch>(async () => reply([]));
    const structured = SPECS.find((spec) => spec.type === "structured")!;
    expect(await run(structured, fetch)).toMatchObject({
      ok: false,
      code: "unsupported_type",
      reason: "unsupported_type",
    });
    expect(await run({ type: "scale", levels: 11 }, fetch)).toMatchObject({
      ok: false,
      code: "unsupported_type",
    });
    expect(await run({ type: "number", min: 0, max: 11, step: 1 }, fetch)).toMatchObject({
      ok: false,
      code: "unsupported_type",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("decodes strictly: anything outside the spec is invalid_answer, keeping the cost", async () => {
    const spec: DecisionSpec = { type: "single_choice", options };
    const good = choiceReply(
      [
        ["a", 0.6],
        ["b", 0.4],
      ],
      "a",
    );
    const bad: Array<[string, unknown]> = [
      ["not an array", { answers: [] }],
      ["no answers", []],
      ["too many answers", [good, good]],
      ["wrong name", [{ ...good, name: "other" }]],
      ["wrong type", [{ type: "predicate", name: "decision", probability: 0.5 }]],
      ["a choice that is not an option", [{ ...good, choice: "z" }]],
      ["a boolean choice", [{ ...good, choice: true }]],
      [
        "probability above 1",
        [
          choiceReply(
            [
              ["a", 1.5],
              ["b", 0],
            ],
            "a",
          ),
        ],
      ],
      [
        "probability as text",
        [
          choiceReply(
            [
              ["a", "0.9" as never],
              ["b", 0.1],
            ],
            "a",
          ),
        ],
      ],
      [
        "a repeated value",
        [
          choiceReply(
            [
              ["a", 0.5],
              ["a", 0.5],
            ],
            "a",
          ),
        ],
      ],
      ["null", [null]],
    ];
    for (const [label, answers] of bad) {
      const outcome = await run(spec, async () => reply(answers));
      expect(outcome, label).toMatchObject({
        ok: false,
        code: "invalid_answer",
        reason: "invalid_answer",
        costNanoUsd: 100_000_000,
      });
    }
    const missingAnswers = await run(spec, async () => reply(undefined));
    expect(missingAnswers).toMatchObject({ ok: false, code: "invalid_answer" });
    expect(await run(spec, async () => new Response("not json", { status: 200 }))).toMatchObject({
      ok: false,
      code: "invalid_answer",
    });
  });

  it("never invents a level from a score without probabilities", async () => {
    // The probability-weighted score is an average, not a level.
    for (const score of [1.4, 9]) {
      const outcome = await run({ type: "scale", levels: 3 }, async () =>
        reply([{ type: "score", name: "decision", score, confidence: 0.5, probabilities: [] }]),
      );
      expect(outcome).toMatchObject({ ok: false, code: "invalid_answer" });
    }
  });

  it("turns a refusal into a failure that keeps the cost", async () => {
    const outcome = await run({ type: "single_choice", options }, async () =>
      reply([{ type: "refusal", name: "decision" }]),
    );
    expect(outcome).toMatchObject({
      ok: false,
      code: "invalid_answer",
      reason: "refusal",
      costNanoUsd: 100_000_000,
    });
  });

  it("classifies provider errors without echoing the key or the body", async () => {
    const spec: DecisionSpec = { type: "boolean", trueCriteria: "y", falseCriteria: "n" };
    const status = (code: number, body = "{}", headers: Record<string, string> = {}) =>
      run(spec, async () => new Response(body, { status: code, headers }));
    expect(await status(401)).toMatchObject({ ok: false, reason: "invalid_key" });
    expect(await status(403)).toMatchObject({ ok: false, reason: "invalid_key" });
    expect(await status(402)).toMatchObject({ ok: false, reason: "no_credit" });
    expect(await status(429, '{"error":{"code":"insufficient_quota"}}')).toMatchObject({
      ok: false,
      reason: "no_credit",
    });
    expect(await status(429, '{"error":{"code":"promo_credits_now"}}')).toMatchObject({
      reason: "no_credit",
    });
    expect(await status(429, "{}", { "retry-after": "3" })).toMatchObject({
      ok: false,
      code: "rate_limited",
      retryAfterMs: 3_000,
    });
    expect(
      await status(400, '{"error":{"code":"refusal","refusal_reason":"content_policy"}}'),
    ).toMatchObject({
      ok: false,
      code: "invalid_answer",
      reason: "refusal",
    });
    expect(await status(400, '{"error":{"code":"invalid_parameter"}}')).toMatchObject({
      ok: false,
      code: "resolver_down",
      reason: "down",
    });
    expect(await status(500)).toMatchObject({ ok: false, reason: "down" });
    const leaked = await status(401, `bad key ${KEY}`);
    expect(JSON.stringify(leaked)).not.toContain(KEY);
    expect(JSON.stringify(leaked)).not.toContain("bad key");
  });

  it("fails without a key, on a network error and on an elapsed deadline", async () => {
    const spec: DecisionSpec = { type: "percent" };
    const fetch = vi.fn<DecisionFetch>(async () => reply([]));
    expect(await run(spec, fetch, { key: null })).toMatchObject({
      ok: false,
      reason: "missing_key",
    });
    expect(fetch).not.toHaveBeenCalled();
    const down = await run(spec, async () => {
      throw new Error("offline");
    });
    expect(down).toMatchObject({ ok: false, reason: "down" });
    const slow = await run(
      spec,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        }),
      { timeoutMs: 20 },
    );
    expect(slow).toMatchObject({ ok: false, code: "timeout" });
  });

  it("refuses a body above 256 KiB", async () => {
    const outcome = await run(
      { type: "percent" },
      async () => new Response("x".repeat(OPENAI_MAX_RESPONSE_BYTES + 1), { status: 200 }),
    );
    expect(outcome).toMatchObject({ ok: false, code: "invalid_answer" });
  });

  it("keeps a resolver saved without `api` on the Responses API", async () => {
    const fetch = vi.fn<DecisionFetch>(async () => textResponse('{"value":true}'));
    await resolveWithOpenAi({
      config,
      key: KEY,
      question: "q",
      spec: { type: "boolean", trueCriteria: "y", falseCriteria: "n" },
      fetch,
      timeoutMs: 10_000,
    });
    expect(fetch.mock.calls[0]![0]).toBe("https://api.openai.com/v1/responses");
  });
});
