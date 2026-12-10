import { assert, describe, it } from "@effect/vitest";
import { Schema } from "effect";

import {
  DecisionAuditRecord,
  DecisionRequestInput,
  DecisionResolver,
  DecisionsSaveResolverInput,
  DecisionResolverConfig,
  DecisionResult,
  DecisionSpec,
  DecisionValue,
} from "./decision";

const accepts = (schema: Schema.Top, value: unknown) =>
  assert.doesNotThrow(() => Schema.decodeUnknownSync(schema as never)(value));
const rejects = (schema: Schema.Top, value: unknown) =>
  assert.throws(() => Schema.decodeUnknownSync(schema as never)(value));

const options = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: `opt-${index}`, label: `Option ${index}` }));

// [valid, invalid] per decision type.
const specCases: Record<string, readonly [unknown, unknown]> = {
  single_choice: [
    { type: "single_choice", options: options(2), allowOther: true },
    { type: "single_choice", options: [...options(2), { id: "opt-0", label: "Duplicate" }] },
  ],
  multi_choice: [
    { type: "multi_choice", options: options(4), min: 1, max: 3 },
    { type: "multi_choice", options: options(3), max: 4 },
  ],
  boolean: [
    { type: "boolean", trueCriteria: "Ship it", falseCriteria: "Hold it" },
    { type: "boolean", trueCriteria: "Ship it" },
  ],
  scale: [
    { type: "scale", levels: 5 },
    { type: "scale", levels: 12 },
  ],
  percent: [{ type: "percent" }, { type: "percent", min: 10 }],
  weighted_split: [
    { type: "weighted_split", options: options(3) },
    { type: "weighted_split", options: options(13) },
  ],
  ranking: [
    { type: "ranking", options: options(12) },
    { type: "ranking", options: options(1) },
  ],
  number: [
    { type: "number", min: 0, max: 10, step: 0.5, unit: "ms" },
    { type: "number", min: 10, max: 0, step: 1 },
  ],
  structured: [
    {
      type: "structured",
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["name"],
        properties: {
          name: { type: "string", maxLength: 40 },
          tier: { enum: ["a", "b"] },
          tags: { type: "array", items: { type: "string" } },
        },
      },
    },
    { type: "structured", jsonSchema: { $ref: "#/definitions/x" } },
  ],
};

const valueCases: Record<string, readonly [unknown, unknown]> = {
  single_choice: [
    { type: "single_choice", optionId: "opt-1" },
    { type: "single_choice", optionId: "opt-1", other: "Both" },
  ],
  multi_choice: [
    { type: "multi_choice", optionIds: ["opt-0", "opt-2"] },
    { type: "multi_choice", optionIds: ["opt-0", "opt-0"] },
  ],
  boolean: [
    { type: "boolean", value: false },
    { type: "boolean", value: "false" },
  ],
  scale: [
    { type: "scale", level: 3 },
    { type: "scale", level: 0 },
  ],
  percent: [
    { type: "percent", value: 42.5 },
    { type: "percent", value: 101 },
  ],
  weighted_split: [
    { type: "weighted_split", weights: { a: 34, b: 33, c: 33 } },
    { type: "weighted_split", weights: { a: 33, b: 33, c: 33 } },
  ],
  ranking: [
    { type: "ranking", order: ["b", "a", "c"] },
    { type: "ranking", order: ["b", "a", "b"] },
  ],
  number: [
    { type: "number", value: 7.5 },
    { type: "number", value: Number.NaN },
  ],
  structured: [
    { type: "structured", value: { name: "x", tags: [] } },
    { type: "structured", value: "x".repeat(9_000) },
  ],
};

const nest = (depth: number): unknown =>
  depth === 1 ? { type: "string" } : { type: "array", items: nest(depth - 1) };

const resolver = {
  resolverId: "res-1",
  name: "Jev",
  kind: "jev",
  config: { kind: "jev", via: "openrouter", model: "jev-1" },
  grant: { projectIds: ["project-1"], roles: ["worker", "solo"], bots: "none" },
  enabled: true,
  secretHint: "a1b2",
  state: "ready",
};

describe("decision contracts", () => {
  for (const [type, [valid, invalid]] of Object.entries(specCases)) {
    it(`decodes a valid ${type} spec and rejects an invalid one`, () => {
      accepts(DecisionSpec, valid);
      rejects(DecisionSpec, invalid);
    });
  }

  for (const [type, [valid, invalid]] of Object.entries(valueCases)) {
    it(`decodes a valid ${type} value and rejects an invalid one`, () => {
      accepts(DecisionValue, valid);
      rejects(DecisionValue, invalid);
    });
  }

  it("rejects a weighted split that sums to 99", () => {
    rejects(DecisionValue, { type: "weighted_split", weights: { a: 50, b: 49 } });
  });

  it("rejects number specs whose step is off-range", () => {
    rejects(DecisionSpec, { type: "number", min: 0, max: 1, step: 0 });
    rejects(DecisionSpec, { type: "number", min: 0, max: 1, step: -0.1 });
    rejects(DecisionSpec, { type: "number", min: 0, max: 10_001, step: 1 });
    accepts(DecisionSpec, { type: "number", min: 0, max: 10_000, step: 1 });
  });

  it("bounds structured schemas by depth and size", () => {
    accepts(DecisionSpec, { type: "structured", jsonSchema: nest(5) });
    rejects(DecisionSpec, { type: "structured", jsonSchema: nest(6) });
    rejects(DecisionSpec, {
      type: "structured",
      jsonSchema: { type: "string", description: "x".repeat(8_200) },
    });
    rejects(DecisionSpec, {
      type: "structured",
      jsonSchema: { type: "object", properties: {}, additionalProperties: true },
    });
  });

  it("validates the request envelope", () => {
    const spec = { type: "boolean", trueCriteria: "yes", falseCriteria: "no" };
    accepts(DecisionRequestInput, {
      question: "Merge now?",
      context: { ci: "green" },
      spec,
      resolverId: "auto",
      recommendation: { type: "boolean", value: true },
      minConfidence: 0.8,
      timeoutMs: 5_000,
      onTimeout: "recommendation",
    });
    rejects(DecisionRequestInput, { question: "Merge?", spec, onTimeout: "recommendation" });
    rejects(DecisionRequestInput, {
      question: "Merge?",
      spec,
      recommendation: { type: "percent", value: 10 },
    });
    rejects(DecisionRequestInput, { question: "Merge?", spec, timeoutMs: 999 });
    rejects(DecisionRequestInput, { question: "Merge?", spec, context: "x".repeat(8_001) });
    rejects(DecisionRequestInput, { question: "x".repeat(2_001), spec });
  });

  it("has no secret fields on resolvers", () => {
    accepts(DecisionResolver, resolver);
    rejects(DecisionResolver, { ...resolver, apiKey: "sk-fake" });
    rejects(DecisionResolver, { ...resolver, config: { ...resolver.config, apiKey: "sk-fake" } });
    rejects(DecisionResolver, { ...resolver, secretHint: "sk-or-fake-full-key" });
    rejects(DecisionResolver, { ...resolver, kind: "openai" });
  });

  it("serves every project: the grant needs no projects and still reads a legacy list", () => {
    const { projectIds: _legacy, ...grant } = resolver.grant;
    accepts(DecisionResolver, { ...resolver, grant });
    accepts(DecisionResolver, resolver);
    accepts(DecisionResolver, { ...resolver, grant: { ...grant, projectIds: [] } });
    accepts(DecisionsSaveResolverInput, {
      name: "Rule",
      config: { kind: "rule", seedMode: "random" },
    });
    accepts(DecisionsSaveResolverInput, { grant: { roles: ["worker"] } });
    accepts(DecisionsSaveResolverInput, { grant: { projectIds: ["project-1"] } });
  });

  it("restricts resolver endpoints", () => {
    accepts(DecisionResolverConfig, { kind: "custom-http", url: "https://example.test/decide" });
    accepts(DecisionResolverConfig, { kind: "custom-http", url: "http://127.0.0.1:8080/d" });
    rejects(DecisionResolverConfig, { kind: "custom-http", url: "http://example.test/decide" });
    rejects(DecisionResolverConfig, { kind: "custom-http", url: "https://u:p@example.test/" });
    rejects(DecisionResolverConfig, {
      kind: "openai",
      model: "gpt",
      pricePerMInput: 1,
      pricePerMOutput: 2,
      baseUrl: "http://localhost/v1",
    });
    rejects(DecisionResolverConfig, { kind: "rule", seedMode: "fixed" });
  });

  it("keeps resolvers saved before the Decisions API and the Experiential provider valid", () => {
    // A resolver saved with the Responses API has no `api`; it must still decode.
    accepts(DecisionResolverConfig, {
      kind: "openai",
      model: "gpt-5",
      pricePerMInput: 1,
      pricePerMOutput: 2,
    });
    for (const api of ["decisions", "responses"]) {
      accepts(DecisionResolverConfig, {
        kind: "openai",
        api,
        model: "gpt-6-luna",
        pricePerMInput: 0.1,
        pricePerMOutput: 0,
      });
    }
    rejects(DecisionResolverConfig, {
      kind: "openai",
      api: "chat",
      model: "gpt-6-luna",
      pricePerMInput: 0.1,
      pricePerMOutput: 0,
    });
    for (const via of ["typesafe", "openrouter", "experiential"]) {
      accepts(DecisionResolverConfig, { kind: "jev", via, model: "clef" });
    }
    rejects(DecisionResolverConfig, { kind: "jev", via: "other", model: "clef" });
  });

  it("ties result status to value and error", () => {
    const base = { decisionId: "d-1", resolvedBy: { kind: "rule", resolverId: "res-1" } };
    accepts(DecisionResult, {
      ...base,
      status: "resolved",
      value: { type: "boolean", value: true },
      probabilities: { true: 0.9, false: 0.1 },
      confidence: 0.9,
    });
    accepts(DecisionResult, { ...base, status: "pending" });
    rejects(DecisionResult, { ...base, status: "resolved" });
    rejects(DecisionResult, { ...base, status: "failed" });
    accepts(DecisionResult, { ...base, status: "failed", error: { code: "budget_exceeded" } });
    rejects(DecisionResult, { ...base, status: "failed", error: { code: "nope" } });
  });

  it("decodes an audit record with a context digest only", () => {
    accepts(DecisionAuditRecord, {
      decisionId: "d-1",
      projectId: "project-1",
      callerKind: "agent",
      resolverId: "res-1",
      type: "percent",
      question: "How sure?",
      contextDigest: "a".repeat(64),
      status: "expired",
      costNanoUsd: 0,
      inputTokens: 0,
      outputTokens: 0,
      deadlineAt: "2026-12-08T00:00:00.000Z",
      createdAt: "2026-12-08T00:00:00.000Z",
    });
  });
});
