// FILE: mcpElicitation.ts
// Purpose: Maps MCP form elicitations (server -> client user input) onto Synara's
//   provider-neutral question card and maps the answers back to an MCP ElicitResult.
// Layer: Provider protocol mapping (pure)
// Exports: mcpElicitationQuestions, mcpElicitationResult, McpFormElicitation

import type {
  ProviderUserInputAnswers,
  UserInputQuestion,
  UserInputQuestionOption,
} from "@synara/contracts";

export interface McpFormElicitation {
  readonly message: string;
  readonly requestedSchema: Record<string, unknown>;
  /** Card header: the permission-display title, server label or server name. */
  readonly header?: string | undefined;
}

// A type alias (not an interface) so it stays assignable to the SDK's indexable ElicitResult.
export type McpElicitResult = {
  readonly action: "accept" | "decline" | "cancel";
  readonly content?: Record<string, string | number | boolean | string[]>;
};

type Property = Record<string, unknown>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function properties(schema: Record<string, unknown>): Array<[string, Property]> {
  const raw = schema.properties;
  if (!isRecord(raw)) return [];
  return Object.entries(raw).flatMap(([id, property]) =>
    isRecord(property) ? [[id, property] as [string, Property]] : [],
  );
}

/** `{ const, title }` choices (titled enums) or `enum` with optional legacy `enumNames`. */
function choicesOf(schema: Property): UserInputQuestionOption[] {
  for (const key of ["oneOf", "anyOf"] as const) {
    const list = schema[key];
    if (Array.isArray(list)) {
      return list.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.const !== "string") return [];
        const label = text(entry.title) ?? entry.const;
        return [{ value: entry.const, label, description: label }];
      });
    }
  }
  const values = schema.enum;
  if (!Array.isArray(values)) return [];
  const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  return values.flatMap((value, index) => {
    if (typeof value !== "string" || !value.trim()) return [];
    const label = text(names[index]) ?? value;
    return [{ value, label, description: label }];
  });
}

function optionsOf(property: Property): {
  readonly options: UserInputQuestionOption[];
  readonly multiSelect: boolean;
} {
  if (property.type === "boolean") {
    return {
      options: [
        { value: "true", label: "Yes", description: "Yes" },
        { value: "false", label: "No", description: "No" },
      ],
      multiSelect: false,
    };
  }
  if (property.type === "array" && isRecord(property.items)) {
    return { options: choicesOf(property.items), multiSelect: true };
  }
  return { options: choicesOf(property), multiSelect: false };
}

/** One card question per schema field; free-form fields take a typed answer. */
export function mcpElicitationQuestions(
  request: McpFormElicitation,
): ReadonlyArray<UserInputQuestion> {
  const fields = properties(request.requestedSchema);
  const header = text(request.header) ?? "Confirmation";
  const message = text(request.message) ?? "The connector needs your input.";
  return fields.map(([id, property], index) => {
    const { options, multiSelect } = optionsOf(property);
    const title = text(property.title);
    const detail = text(property.description);
    // The first field carries the server's message; later ones their own wording.
    const question =
      index === 0
        ? [message, title ?? detail].filter(Boolean).join("\n\n")
        : (detail ?? title ?? message);
    const card: UserInputQuestion = {
      id,
      header: fields.length === 1 ? header : (title ?? header),
      question,
      options,
      multiSelect,
    };
    return options.length === 0 ? Object.assign(card, { allowCustomAnswer: true }) : card;
  });
}

function first(answer: ProviderUserInputAnswers[string] | undefined): string | undefined {
  if (typeof answer === "string") return answer;
  return Array.isArray(answer) ? answer[0] : undefined;
}

function coerce(
  property: Property,
  answer: ProviderUserInputAnswers[string] | undefined,
): string | number | boolean | string[] | undefined {
  if (answer === null || answer === undefined) return undefined;
  if (property.type === "array") return typeof answer === "string" ? [answer] : [...answer];
  const value = first(answer)?.trim();
  if (value === undefined || value === "") return undefined;
  if (property.type === "boolean") {
    const normalized = value.toLowerCase();
    if (["true", "yes", "1", "on"].includes(normalized)) return true;
    if (["false", "no", "0", "off"].includes(normalized)) return false;
    return undefined;
  }
  if (property.type === "number" || property.type === "integer") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || (property.type === "integer" && !Number.isInteger(parsed))) {
      return undefined;
    }
    return parsed;
  }
  return value;
}

/**
 * A dismissed card is a `cancel`; an answered card is an `accept` carrying the typed
 * values. A required field left empty declines rather than sending partial content.
 */
export function mcpElicitationResult(
  request: McpFormElicitation,
  outcome: { readonly answers: ProviderUserInputAnswers; readonly cancelled: boolean },
): McpElicitResult {
  if (outcome.cancelled) return { action: "cancel" };
  const required = new Set(
    Array.isArray(request.requestedSchema.required)
      ? request.requestedSchema.required.filter((id): id is string => typeof id === "string")
      : [],
  );
  const content: Record<string, string | number | boolean | string[]> = {};
  for (const [id, property] of properties(request.requestedSchema)) {
    const value = coerce(property, outcome.answers[id]);
    if (value === undefined) {
      if (required.has(id)) return { action: "decline" };
      continue;
    }
    content[id] = value;
  }
  return { action: "accept", content };
}
