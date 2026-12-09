// FILE: DecisionValueEditor.tsx
// Purpose: Answer controls for the decision types the question form cannot express (DEC-20).
// Layer: Web chat component
// Exports: DecisionValueEditor, initialDecisionRaw, splitTotal

import type { DecisionSpec, DecisionValue } from "@synara/contracts";
import { useState } from "react";
import { useTranslation } from "~/i18n";
import { ArrowDownIcon, ArrowUpIcon } from "~/lib/icons";
import { cn } from "~/lib/utils";
import { IconButton } from "../ui/icon-button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";

type EditorSpec = Extract<
  DecisionSpec,
  { type: "percent" | "weighted_split" | "number" | "ranking" | "structured" }
>;

export function isEditorSpec(spec: DecisionSpec): spec is EditorSpec {
  return (
    spec.type === "percent" ||
    spec.type === "weighted_split" ||
    spec.type === "number" ||
    spec.type === "ranking" ||
    spec.type === "structured"
  );
}

const numberOrUndefined = (text: string): number | undefined => {
  if (text.trim() === "") return undefined;
  const value = Number(text);
  return Number.isFinite(value) ? value : undefined;
};

/**
 * The raw answer the editor starts from: a ranking in the spec's order, a
 * structured answer from the agent's recommendation. Nothing else is prefilled.
 */
export function initialDecisionRaw(
  spec: EditorSpec,
  recommendation: DecisionValue | undefined,
): unknown {
  if (spec.type === "ranking") return spec.options.map((option) => option.id);
  if (spec.type === "structured" && recommendation?.type === "structured") {
    return recommendation.value;
  }
  return undefined;
}

/** The sum of a split, or null while a weight is missing or not a whole number. */
export function splitTotal(raw: unknown): number | null {
  if (typeof raw !== "object" || raw === null) return null;
  const weights = Object.values(raw as Record<string, unknown>);
  if (!weights.every((weight) => Number.isInteger(weight))) return null;
  return (weights as number[]).reduce((sum, weight) => sum + weight, 0);
}

/**
 * Plain inputs for percent, weighted split, number, ranking and structured
 * answers. It reports the raw answer; the card validates it with
 * `normalizeAnswer` before anything can be sent.
 */
export function DecisionValueEditor({
  spec,
  recommendation,
  disabled,
  raw,
  fits,
  onChange,
}: {
  spec: EditorSpec;
  recommendation: DecisionValue | undefined;
  disabled: boolean;
  raw: unknown;
  /** The raw answer passes `normalizeAnswer` for the spec. */
  fits: boolean;
  onChange: (raw: unknown) => void;
}) {
  const { t } = useTranslation();
  // Field text is kept as typed, so an unfinished number is not rewritten.
  const [texts, setTexts] = useState<Record<string, string>>(() =>
    spec.type === "structured" && recommendation?.type === "structured"
      ? { json: JSON.stringify(recommendation.value, null, 2) }
      : {},
  );
  const setText = (key: string, text: string) => {
    const next = { ...texts, [key]: text };
    setTexts(next);
    return next;
  };

  switch (spec.type) {
    case "percent":
    case "number": {
      const label =
        spec.type === "percent"
          ? t("chat:decisionCard_percentLabel")
          : t("chat:decisionCard_numberLabel");
      return (
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <Input
              type="number"
              size="sm"
              className="max-w-40"
              aria-label={label}
              min={spec.type === "percent" ? 0 : spec.min}
              max={spec.type === "percent" ? 100 : spec.max}
              step={spec.type === "percent" ? "any" : spec.step}
              value={texts.value ?? ""}
              disabled={disabled}
              onChange={(event) =>
                onChange(numberOrUndefined(setText("value", event.target.value).value ?? ""))
              }
            />
            <span className="text-ui-sm text-muted-foreground">
              {spec.type === "percent" ? "%" : (spec.unit ?? "")}
            </span>
          </div>
          {spec.type === "number" ? (
            <p className="text-ui-xs text-muted-foreground">
              {t("chat:decisionCard_numberRange", {
                min: spec.min,
                max: spec.max,
                step: spec.step,
              })}
            </p>
          ) : null}
        </div>
      );
    }
    case "weighted_split": {
      const total = splitTotal(raw);
      return (
        <div className="space-y-1.5">
          {spec.options.map((option) => (
            <div key={option.id} className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-ui" dir="auto">
                {option.label}
              </span>
              <Input
                type="number"
                size="sm"
                className="w-24"
                aria-label={t("chat:decisionCard_weightLabel", { label: option.label })}
                min={0}
                max={100}
                step={1}
                value={texts[option.id] ?? ""}
                disabled={disabled}
                onChange={(event) => {
                  const next = setText(option.id, event.target.value);
                  onChange(
                    Object.fromEntries(
                      spec.options.map((entry) => [
                        entry.id,
                        numberOrUndefined(next[entry.id] ?? ""),
                      ]),
                    ),
                  );
                }}
              />
              <span className="text-ui-sm text-muted-foreground">%</span>
            </div>
          ))}
          <p
            role="status"
            className={cn(
              "text-ui-sm tabular-nums",
              total === 100 ? "text-muted-foreground" : "text-destructive",
            )}
          >
            {t("chat:decisionCard_splitTotal", { total: total ?? "–" })}
            {total === 100 ? null : ` · ${t("chat:decisionCard_splitMustTotal")}`}
          </p>
        </div>
      );
    }
    case "ranking": {
      const ids = Array.isArray(raw) ? (raw as string[]) : spec.options.map((option) => option.id);
      const labels = new Map(spec.options.map((option) => [option.id, option.label]));
      const move = (index: number, by: -1 | 1) => {
        const next = [...ids];
        [next[index], next[index + by]] = [next[index + by]!, next[index]!];
        onChange(next);
      };
      return (
        <ol className="space-y-1">
          {ids.map((id, index) => {
            const label = labels.get(id) ?? id;
            return (
              <li
                key={id}
                className="flex items-center gap-2 rounded-lg border border-border px-2 py-1"
              >
                <span className="w-5 text-ui-sm text-muted-foreground tabular-nums">
                  {index + 1}
                </span>
                <span className="min-w-0 flex-1 truncate text-ui" dir="auto">
                  {label}
                </span>
                <IconButton
                  label={t("chat:decisionCard_moveUp", { label })}
                  disabled={disabled || index === 0}
                  onClick={() => move(index, -1)}
                >
                  <ArrowUpIcon className="size-3.5" />
                </IconButton>
                <IconButton
                  label={t("chat:decisionCard_moveDown", { label })}
                  disabled={disabled || index === ids.length - 1}
                  onClick={() => move(index, 1)}
                >
                  <ArrowDownIcon className="size-3.5" />
                </IconButton>
              </li>
            );
          })}
        </ol>
      );
    }
    case "structured": {
      const text = texts.json ?? "";
      let parsed: { ok: true; value: unknown } | { ok: false } | null = null;
      if (text.trim() !== "") {
        try {
          parsed = { ok: true, value: JSON.parse(text) };
        } catch {
          parsed = { ok: false };
        }
      }
      return (
        <div className="space-y-1">
          <Textarea
            aria-label={t("chat:decisionCard_jsonLabel")}
            className="font-mono"
            rows={5}
            spellCheck={false}
            value={text}
            disabled={disabled}
            onChange={(event) => {
              const next = setText("json", event.target.value).json ?? "";
              try {
                onChange(next.trim() === "" ? undefined : JSON.parse(next));
              } catch {
                onChange(undefined);
              }
            }}
          />
          {parsed && !parsed.ok ? (
            <p className="text-ui-sm text-destructive">{t("chat:decisionCard_jsonInvalid")}</p>
          ) : parsed && !fits ? (
            <p className="text-ui-sm text-destructive">{t("chat:decisionCard_jsonMismatch")}</p>
          ) : null}
        </div>
      );
    }
  }
}
