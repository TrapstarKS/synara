import type { DecisionSpec, DecisionValue } from "@synara/contracts";

// One short, human-readable line for a typed decision value, used by the
// delivery message (DEC-15) and the transcript card (DEC-19). Option ids are
// shown by their label when the spec has one.

const MAX_STRUCTURED_CHARS = 300;

const labelsOf = (spec: DecisionSpec): ReadonlyMap<string, string> =>
  new Map(
    "options" in spec ? spec.options.map((option) => [option.id, option.label] as const) : [],
  );

export const describeDecisionValue = (spec: DecisionSpec, value: DecisionValue): string => {
  const labels = labelsOf(spec);
  const label = (id: string) => labels.get(id) ?? id;
  switch (value.type) {
    case "single_choice":
      return value.optionId === undefined ? (value.other ?? "") : label(value.optionId);
    case "multi_choice":
      return value.optionIds.length === 0 ? "none" : value.optionIds.map(label).join(", ");
    case "boolean":
      return value.value ? "yes" : "no";
    case "scale":
      return spec.type === "scale" ? `${value.level} of ${spec.levels}` : String(value.level);
    case "percent":
      return `${value.value}%`;
    case "weighted_split":
      return Object.entries(value.weights)
        .map(([id, weight]) => `${label(id)} ${weight}%`)
        .join(", ");
    case "ranking":
      return value.order.map(label).join(" > ");
    case "number":
      return spec.type === "number" && spec.unit
        ? `${value.value} ${spec.unit}`
        : String(value.value);
    case "structured": {
      const text = JSON.stringify(value.value);
      return text.length > MAX_STRUCTURED_CHARS ? `${text.slice(0, MAX_STRUCTURED_CHARS)}…` : text;
    }
  }
};
