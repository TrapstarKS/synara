import type { DecisionSpec } from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import type { DecisionFetch } from "./http.ts";
import {
  CLEF_MODEL,
  JEV_DOWN_COOLDOWN_MS,
  JEV_EXPERIENTIAL_BASE_URL,
  JEV_INVALID_KEY_COOLDOWN_MS,
  JEV_OPENROUTER_URL,
  jevFallbackPricePerMInput,
  makeJevCircuit,
  resolveWithJev,
  type JevOutcome,
} from "./jev.ts";

// Fake keys only; no request leaves the process.
const TYPESAFE_KEY = "ts-test-key-not-real";
const OPENROUTER_KEY = "sk-or-test-key-not-real";
const config = { kind: "jev", via: "typesafe", model: "jev-1" } as const;

const options = [
  { id: "a", label: "A" },
  { id: "b", label: "B" },
  { id: "c", label: "C" },
];

const json = (body: unknown, init?: ResponseInit) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });

const resolve = (spec: DecisionSpec, fetch: DecisionFetch, key: string | null = TYPESAFE_KEY) =>
  resolveWithJev({
    config,
    key,
    question: "Which map?",
    context: "ctx",
    spec,
    fetch,
    typesafeBaseUrl: "https://jev.test/v1",
  });

const choiceAnswer = (probabilities: Record<string, number>, choice = "b") => ({
  model: "jev-1",
  answers: { decision: { type: "choice", choice, probabilities, confidence: 0.7 } },
  usage: { input_tokens: 1_000_000, output_tokens: 3 },
});

/** Never settles until its signal aborts. */
const hanging: DecisionFetch = (_url, init) =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
  });

describe("resolveWithJev", () => {
  it("posts state and questions to TypeSafe and reads a typed choice", async () => {
    const fetch = vi.fn<DecisionFetch>(async () => json(choiceAnswer({ a: 0.1, b: 0.7, c: 0.2 })));
    const outcome = await resolveWithJev({
      config,
      key: TYPESAFE_KEY,
      question: "Which map?",
      context: "ctx",
      recommendation: { type: "single_choice", optionId: "a" },
      why: "because",
      spec: { type: "single_choice", options },
      fetch,
      typesafeBaseUrl: "https://jev.test/v1/",
    });
    expect(outcome).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "b" },
        probabilities: { a: 0.1, b: 0.7, c: 0.2 },
        confidence: 0.7,
        model: "jev-1",
        // 1M input tokens at the default US$ 0.042/M.
        costNanoUsd: 42_000_000,
        inputTokens: 1_000_000,
        outputTokens: 3,
      },
    });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("https://jev.test/v1/systemone");
    expect((init.headers as Record<string, string>).authorization).toBe(`Bearer ${TYPESAFE_KEY}`);
    expect(init.redirect).toBe("error");
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("jev-1");
    expect(body.state).toEqual({
      question: "Which map?",
      context: "ctx",
      recommendation: { type: "single_choice", optionId: "a" },
      why: "because",
    });
    expect(body.questions.decision.type).toBe("choice");
  });

  it("routes an sk-or- key through OpenRouter Decisions with the reported cost", async () => {
    const fetch = vi.fn<DecisionFetch>(async () =>
      json({
        ...choiceAnswer({ a: 0.2, b: 0.8, c: 0 }),
        usage: { input_tokens: 10, output_tokens: 1, cost: 0.000002 },
      }),
    );
    const outcome = await resolve({ type: "single_choice", options }, fetch, OPENROUTER_KEY);
    expect(outcome.ok && outcome.value.costNanoUsd).toBe(2_000);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(JEV_OPENROUTER_URL);
    expect(JSON.parse(init.body as string).model).toBe("~typesafe/jev-latest");
    expect((init.headers as Record<string, string>)["x-title"]).toBe("Synara");
  });

  it("reads split, ranking, percent, boolean, multi, scale and number", async () => {
    const probs = { a: 0.5, b: 0.3, c: 0.2 };
    const cases: Array<[DecisionSpec, unknown, unknown]> = [
      [
        { type: "weighted_split", options },
        choiceAnswer(probs).answers,
        { type: "weighted_split", weights: { a: 50, b: 30, c: 20 } },
      ],
      [
        { type: "ranking", options },
        choiceAnswer(probs).answers,
        { type: "ranking", order: ["a", "b", "c"] },
      ],
      [
        { type: "percent" },
        { decision: { type: "noul", noul: 0.42 } },
        { type: "percent", value: 42 },
      ],
      [
        { type: "boolean", trueCriteria: "yes", falseCriteria: "no" },
        { decision: { type: "noul", noul: 0.2 } },
        { type: "boolean", value: false },
      ],
      [
        { type: "multi_choice", options },
        {
          "option:a": { type: "noul", noul: 0.9 },
          "option:b": { type: "noul", noul: 0.1 },
          "option:c": { type: "noul", noul: 0.6 },
        },
        { type: "multi_choice", optionIds: ["a", "c"] },
      ],
      [
        { type: "scale", levels: 3 },
        {
          decision: {
            type: "score",
            score: 2,
            probabilities: { "0": 0.1, "1": 0.2, "2": 0.7 },
            confidence: 0.7,
          },
        },
        { type: "scale", level: 3 },
      ],
      [
        { type: "number", min: 0, max: 10, step: 5 },
        {
          decision: {
            type: "score",
            score: 1,
            probabilities: { "0": 0.1, "1": 0.8, "2": 0.1 },
            confidence: 0.8,
          },
        },
        { type: "number", value: 5 },
      ],
    ];
    for (const [spec, answers, value] of cases) {
      const outcome = await resolve(spec, async () => json({ model: "jev-1", answers }));
      expect(outcome.ok && outcome.value.value).toEqual(value);
    }
  });

  it("refuses structured before any fetch", async () => {
    const fetch = vi.fn<DecisionFetch>();
    const outcome = await resolve(
      { type: "structured", jsonSchema: { type: "object", properties: {} } },
      fetch,
    );
    expect(outcome).toEqual({ ok: false, code: "unsupported_type", reason: "unsupported_type" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fails clearly without a key and never fetches", async () => {
    const fetch = vi.fn<DecisionFetch>();
    const outcome = await resolve({ type: "single_choice", options }, fetch, null);
    expect(outcome).toEqual({ ok: false, code: "resolver_down", reason: "missing_key" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("classifies provider errors", async () => {
    const spec: DecisionSpec = { type: "single_choice", options };
    const cases: Array<[Response, Partial<JevOutcome>]> = [
      [new Response("no", { status: 401 }), { code: "resolver_down", reason: "invalid_key" }],
      [new Response("no", { status: 403 }), { code: "resolver_down", reason: "invalid_key" }],
      [new Response("pay", { status: 402 }), { code: "resolver_down", reason: "no_credit" }],
      [
        new Response("Insufficient credits", { status: 400 }),
        { code: "resolver_down", reason: "no_credit" },
      ],
      [
        new Response("slow", { status: 429, headers: { "retry-after": "7" } }),
        { code: "rate_limited", reason: "rate_limited", retryAfterMs: 7_000 },
      ],
      [new Response("boom", { status: 503 }), { code: "resolver_down", reason: "down" }],
      [new Response("gone", { status: 404 }), { code: "resolver_down", reason: "down" }],
      [
        json({ answers: { decision: { type: "choice", choice: "zzz", probabilities: {} } } }),
        { code: "invalid_answer" },
      ],
      [new Response("not json"), { code: "invalid_answer" }],
    ];
    for (const [response, expected] of cases) {
      const outcome = await resolve(spec, async () => response);
      expect(outcome).toMatchObject({ ok: false, ...expected });
    }
  });

  it("maps a network error to down and an elapsed deadline to timeout", async () => {
    const spec: DecisionSpec = { type: "single_choice", options };
    expect(await resolve(spec, async () => Promise.reject(new TypeError("offline")))).toMatchObject(
      {
        reason: "down",
      },
    );
    const outcome = await resolveWithJev({
      config,
      key: TYPESAFE_KEY,
      question: "q",
      spec,
      fetch: hanging,
      timeoutMs: 5,
    });
    expect(outcome).toEqual({ ok: false, code: "timeout", reason: "timeout" });
  });

  it("aborts with the caller's signal", async () => {
    const controller = new AbortController();
    const pending = resolveWithJev({
      config,
      key: TYPESAFE_KEY,
      question: "q",
      spec: { type: "single_choice", options },
      fetch: hanging,
      signal: controller.signal,
    });
    controller.abort();
    expect(await pending).toMatchObject({ ok: false, code: "timeout" });
  });
});

// Ported from the parallel DEC-08 (card/DEC-08@1af1a30da).
describe("resolveWithJev, parallel DEC-08 cases", () => {
  const spec: DecisionSpec = { type: "single_choice", options };
  const answer = async () => json(choiceAnswer({ a: 0.2, b: 0.8, c: 0 }));

  it("keeps an explicit OpenRouter model id", async () => {
    const fetch = vi.fn<DecisionFetch>(answer);
    await resolveWithJev({
      config: { ...config, model: "~typesafe/jev-1.14" },
      key: OPENROUTER_KEY,
      question: "q",
      spec,
      fetch,
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string).model).toBe("~typesafe/jev-1.14");
  });

  it("honours an edited input price", async () => {
    const outcome = await resolveWithJev({
      config,
      key: TYPESAFE_KEY,
      question: "q",
      spec,
      fetch: answer,
      pricePerMInput: 1,
      typesafeBaseUrl: "https://jev.test/v1",
    });
    // 1M input tokens at US$ 1/M.
    expect(outcome.ok && outcome.value.costNanoUsd).toBe(1_000_000_000);
  });

  it("never echoes the key or the provider body", async () => {
    const outcome = await resolve(
      spec,
      async () => new Response(`bad key ${TYPESAFE_KEY}`, { status: 401 }),
    );
    expect(JSON.stringify(outcome)).not.toContain(TYPESAFE_KEY);
    expect(JSON.stringify(outcome)).not.toContain("bad key");
  });
});

describe("makeJevCircuit", () => {
  it("honours Retry-After, capped at the refused-key cooldown", () => {
    let now = 0;
    const circuit = makeJevCircuit(() => now);
    const limited = (retryAfterMs: number) =>
      ({ ok: false, code: "rate_limited", reason: "rate_limited", retryAfterMs }) as const;
    circuit.record("r", limited(10_000));
    now = 4_000;
    expect(circuit.check("r")).toBe("rate_limited");
    now = 10_001;
    expect(circuit.check("r")).toBeNull();
    circuit.record("r", limited(999_999_000));
    now += JEV_INVALID_KEY_COOLDOWN_MS + 1;
    expect(circuit.check("r")).toBeNull();
  });

  it("keeps a refused key out for 30 minutes and three outages out for 60 s", () => {
    let now = 0;
    const circuit = makeJevCircuit(() => now);
    circuit.record("r1", { ok: false, code: "resolver_down", reason: "invalid_key" });
    expect(circuit.check("r1")).toBe("invalid_key");
    now = JEV_INVALID_KEY_COOLDOWN_MS + 1;
    expect(circuit.check("r1")).toBeNull();

    const down = { ok: false, code: "resolver_down", reason: "down" } as const;
    circuit.record("r2", down);
    circuit.record("r2", down);
    expect(circuit.check("r2")).toBeNull();
    circuit.record("r2", down);
    expect(circuit.check("r2")).toBe("down");
    now += JEV_DOWN_COOLDOWN_MS + 1;
    expect(circuit.check("r2")).toBeNull();
  });

  it("clears the outage streak on success", () => {
    const circuit = makeJevCircuit(() => 0);
    const down = { ok: false, code: "resolver_down", reason: "down" } as const;
    circuit.record("r", down);
    circuit.record("r", down);
    circuit.record("r", {
      ok: true,
      value: {
        value: { type: "boolean", value: true },
        model: "m",
        costNanoUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
      },
    });
    circuit.record("r", down);
    expect(circuit.check("r")).toBeNull();
  });
});

// Experiential Labs gateway: POST /v1/systemone, serving jev-latest and clef.
describe("resolveWithJev on Experiential Labs", () => {
  const EXPERIENTIAL_KEY = "exp-test-key-not-real";
  const experiential = { kind: "jev", via: "experiential", model: "jev-latest" } as const;
  const spec: DecisionSpec = { type: "single_choice", options };
  const answer = async () => json(choiceAnswer({ a: 0.2, b: 0.8, c: 0 }));
  const run = (
    fetch: DecisionFetch,
    overrides: Partial<Parameters<typeof resolveWithJev>[0]> = {},
  ) =>
    resolveWithJev({
      config: experiential,
      key: EXPERIENTIAL_KEY,
      question: "Which map?",
      spec,
      fetch,
      ...overrides,
    });

  it("posts to the Experiential /v1/systemone endpoint with the saved model and the key", async () => {
    const fetch = vi.fn<DecisionFetch>(answer);
    const outcome = await run(fetch);
    expect(outcome.ok).toBe(true);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${JEV_EXPERIENTIAL_BASE_URL}/systemone`);
    expect(url).toBe("https://api.experientiallabs.ai/v1/systemone");
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${EXPERIENTIAL_KEY}`,
    );
    expect((init.headers as Record<string, string>)["x-title"]).toBeUndefined();
    const body = JSON.parse(init.body as string);
    expect(body.model).toBe("jev-latest");
    expect(body.state).toEqual({ question: "Which map?" });
    expect(Object.keys(body).toSorted()).toEqual(["model", "questions", "state"]);
  });

  it("never reroutes an sk-or- key to OpenRouter and keeps the model id as typed", async () => {
    const fetch = vi.fn<DecisionFetch>(answer);
    await run(fetch, { key: OPENROUTER_KEY });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${JEV_EXPERIENTIAL_BASE_URL}/systemone`);
    expect(JSON.parse(init.body as string).model).toBe("jev-latest");
  });

  it("asks Clef with the same questions and uses the cost Experiential reports", async () => {
    const fetch = vi.fn<DecisionFetch>(async () =>
      json({
        id: "decision_1",
        model: "clef",
        answers: {
          decision: {
            type: "choice",
            choice: "a",
            probabilities: { a: 0.9, b: 0.1, c: 0 },
            confidence: 0.9,
          },
        },
        usage: { input_tokens: 74, output_tokens: 0, cost: 0.0000178, is_byok: false },
        provider: "experiential",
      }),
    );
    const outcome = await run(fetch, { config: { ...experiential, model: "clef" } });
    expect(outcome).toEqual({
      ok: true,
      value: {
        value: { type: "single_choice", optionId: "a" },
        probabilities: { a: 0.9, b: 0.1, c: 0 },
        confidence: 0.9,
        model: "clef",
        costNanoUsd: 17_800,
        inputTokens: 74,
        outputTokens: 0,
      },
    });
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string).model).toBe("clef");
  });

  it("prices Clef at US$ 0.24/M when no cost is reported", async () => {
    const outcome = await run(async () => json(choiceAnswer({ a: 0.2, b: 0.8, c: 0 })), {
      config: { ...experiential, model: CLEF_MODEL },
    });
    expect(outcome.ok && outcome.value.costNanoUsd).toBe(240_000_000);
    expect(jevFallbackPricePerMInput({ ...experiential, model: "jev-latest" })).toBe(0.042);
  });

  it("reads a true/false noul as a boolean, and never invents a percent from it", async () => {
    const verdict = async () =>
      json({
        model: "jev-latest",
        answers: { decision: { type: "noul", noul: "true" } },
        usage: {},
      });
    const boolean = await run(verdict, {
      spec: { type: "boolean", trueCriteria: "yes", falseCriteria: "no" },
    });
    expect(boolean.ok && boolean.value.value).toEqual({ type: "boolean", value: true });
    const percent = await run(verdict, { spec: { type: "percent" } });
    expect(percent).toMatchObject({ ok: false, code: "invalid_answer" });
    const unknown = await run(
      async () => json({ answers: { decision: { type: "noul", noul: "unknown" } } }),
      { spec: { type: "boolean", trueCriteria: "yes", falseCriteria: "no" } },
    );
    expect(unknown).toMatchObject({ ok: false, code: "invalid_answer" });
  });

  it("separates a missing balance from a rate limit on 429", async () => {
    const limited = (code: string, headers: Record<string, string> = {}) =>
      run(
        async () =>
          new Response(
            JSON.stringify({ error: { code, message: `no balance for ${EXPERIENTIAL_KEY}` } }),
            {
              status: 429,
              headers,
            },
          ),
      );
    expect(await limited("insufficient_quota")).toMatchObject({ ok: false, reason: "no_credit" });
    expect(await limited("promo_credits_now")).toMatchObject({ ok: false, reason: "no_credit" });
    expect(await limited("rate_limit_exceeded", { "retry-after": "7" })).toMatchObject({
      ok: false,
      code: "rate_limited",
      retryAfterMs: 7_000,
    });
    const refused = await run(async () => new Response("{}", { status: 402 }));
    expect(refused).toMatchObject({ ok: false, reason: "no_credit" });
    const badKey = await run(async () => new Response("{}", { status: 401 }));
    expect(badKey).toMatchObject({ ok: false, reason: "invalid_key" });
    expect(JSON.stringify(await limited("insufficient_quota"))).not.toContain(EXPERIENTIAL_KEY);
  });
});
