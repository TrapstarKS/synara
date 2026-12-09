import { DecisionSpec } from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { cutDecisionContext, responseJsonSchemaOf, valueJsonSchemaOf } from "./decisionSchema";

const spec = Schema.decodeUnknownSync(DecisionSpec);
const opts = (...ids: string[]) => ids.map((id) => ({ id, label: id.toUpperCase() }));

/** OpenAI strict mode: every object closes additionalProperties and requires all keys. */
const assertStrict = (schema: unknown): void => {
  if (Array.isArray(schema)) return schema.forEach(assertStrict);
  if (schema === null || typeof schema !== "object") return;
  const node = schema as Record<string, unknown>;
  expect(node).not.toHaveProperty("minLength");
  expect(node).not.toHaveProperty("maxLength");
  if (node.type === "object") {
    expect(node.additionalProperties).toBe(false);
    expect([...(node.required as string[])].toSorted()).toEqual(
      Object.keys(node.properties as object).toSorted(),
    );
  }
  Object.values(node).forEach(assertStrict);
};

const specs = {
  single_choice: spec({ type: "single_choice", options: opts("a", "b"), allowOther: true }),
  multi_choice: spec({ type: "multi_choice", options: opts("a", "b", "c"), max: 2 }),
  boolean: spec({ type: "boolean", trueCriteria: "yes", falseCriteria: "no" }),
  scale: spec({ type: "scale", levels: 5 }),
  percent: spec({ type: "percent" }),
  weighted_split: spec({ type: "weighted_split", options: opts("a", "b") }),
  ranking: spec({ type: "ranking", options: opts("a", "b", "c") }),
  number: spec({ type: "number", min: 1, max: 9, step: 2, unit: "GB" }),
  structured: spec({
    type: "structured",
    jsonSchema: {
      type: "object",
      properties: {
        name: { type: "string", maxLength: 10 },
        nested: { type: "object", properties: { flag: { type: "boolean" } } },
      },
      required: ["name"],
    },
  }),
};

describe("responseJsonSchemaOf", () => {
  it.each(Object.entries(specs))("is a strict { value, rationale } object for %s", (_, s) => {
    const schema = responseJsonSchemaOf(s);
    expect(schema).toMatchObject({
      type: "object",
      required: ["value", "rationale"],
      additionalProperties: false,
      properties: { value: valueJsonSchemaOf(s), rationale: { type: ["string", "null"] } },
    });
    assertStrict(schema);
  });
});

describe("valueJsonSchemaOf", () => {
  it.each([
    [
      "single_choice",
      {
        anyOf: [
          { type: "string", enum: ["a", "b"] },
          { type: "object", properties: { other: { type: "string" } } },
        ],
      },
    ],
    ["multi_choice", { type: "array", minItems: 0, maxItems: 2, items: { enum: ["a", "b", "c"] } }],
    ["boolean", { type: "boolean" }],
    ["scale", { type: "integer", minimum: 1, maximum: 5 }],
    ["percent", { type: "number", minimum: 0, maximum: 100 }],
    [
      "weighted_split",
      {
        type: "object",
        properties: { a: { type: "integer" }, b: { type: "integer" } },
        required: ["a", "b"],
      },
    ],
    ["ranking", { type: "array", minItems: 3, maxItems: 3 }],
    ["number", { type: "number", minimum: 1, maximum: 9 }],
    [
      "structured",
      {
        type: "object",
        required: ["name", "nested"],
        properties: {
          name: { type: "string" },
          nested: {
            anyOf: [{ type: "object", required: ["flag"] }, { type: "null" }],
          },
        },
      },
    ],
  ] as const)("describes %s", (type, expected) => {
    expect(valueJsonSchemaOf(specs[type])).toMatchObject(expected);
  });

  it("keeps a plain enum when other answers are not allowed", () => {
    expect(valueJsonSchemaOf(spec({ type: "single_choice", options: opts("a", "b") }))).toEqual({
      type: "string",
      enum: ["a", "b"],
    });
  });
});

describe("cutDecisionContext", () => {
  it("passes short text and serializes objects", () => {
    expect(cutDecisionContext("hi")).toBe("hi");
    expect(cutDecisionContext({ a: 1 })).toBe('{"a":1}');
  });

  it("cuts at 8,000 characters without splitting a surrogate pair", () => {
    expect(cutDecisionContext("x".repeat(9_000))).toHaveLength(8_000);
    const cut = cutDecisionContext(`${"x".repeat(7_999)}😀tail`);
    expect(cut).toBe("x".repeat(7_999));
  });
});
