import { describe, expect, it } from "vitest";

import { mcpElicitationQuestions, mcpElicitationResult } from "./mcpElicitation.ts";

const googleConfirmation = {
  header: "Google Docs",
  message: 'This agent wants to read **"AVS Update 2"** from an external user. Allow?',
  requestedSchema: {
    type: "object",
    properties: {
      approval_choice: {
        type: "string",
        title: "Allow this app to use read_doc for this owner?",
        enum: ["ALLOW_ONCE", "ALLOW_OWNER_ALWAYS", "DENY_ONCE"],
        enumNames: ["Allow once", "Always allow for this owner", "Don't allow"],
      },
    },
    required: ["approval_choice"],
  },
};

describe("mcpElicitationQuestions", () => {
  it("turns an enum confirmation into one card with labelled choices", () => {
    expect(mcpElicitationQuestions(googleConfirmation)).toEqual([
      {
        id: "approval_choice",
        header: "Google Docs",
        question:
          'This agent wants to read **"AVS Update 2"** from an external user. Allow?\n\nAllow this app to use read_doc for this owner?',
        options: [
          { value: "ALLOW_ONCE", label: "Allow once", description: "Allow once" },
          {
            value: "ALLOW_OWNER_ALWAYS",
            label: "Always allow for this owner",
            description: "Always allow for this owner",
          },
          { value: "DENY_ONCE", label: "Don't allow", description: "Don't allow" },
        ],
        multiSelect: false,
      },
    ]);
  });

  it("supports titled oneOf choices, booleans and free text", () => {
    const questions = mcpElicitationQuestions({
      message: "Configure",
      requestedSchema: {
        properties: {
          color: { type: "string", oneOf: [{ const: "r", title: "Red" }] },
          ok: { type: "boolean", title: "Proceed?" },
          note: { type: "string", description: "Anything else" },
        },
      },
    });
    expect(questions.map((question) => question.options.map((option) => option.value))).toEqual([
      ["r"],
      ["true", "false"],
      [],
    ]);
    expect(questions[2]).toMatchObject({ allowCustomAnswer: true, question: "Anything else" });
  });
});

describe("mcpElicitationResult", () => {
  it("accepts with the chosen enum value", () => {
    expect(
      mcpElicitationResult(googleConfirmation, {
        answers: { approval_choice: "ALLOW_ONCE" },
        cancelled: false,
      }),
    ).toEqual({ action: "accept", content: { approval_choice: "ALLOW_ONCE" } });
  });

  it("cancels a dismissed card and declines a missing required answer", () => {
    expect(mcpElicitationResult(googleConfirmation, { answers: {}, cancelled: true })).toEqual({
      action: "cancel",
    });
    expect(mcpElicitationResult(googleConfirmation, { answers: {}, cancelled: false })).toEqual({
      action: "decline",
    });
  });

  it("coerces booleans and numbers to their schema types", () => {
    const request = {
      message: "m",
      requestedSchema: {
        properties: { ok: { type: "boolean" }, count: { type: "integer" } },
      },
    };
    expect(
      mcpElicitationResult(request, { answers: { ok: "true", count: "3" }, cancelled: false }),
    ).toEqual({ action: "accept", content: { ok: true, count: 3 } });
  });
});
