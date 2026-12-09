// FILE: DecisionRequestCard.tsx
// Purpose: The transcript card of a decision an agent handed to a person (DEC-19, DEC-20).
// Layer: Web chat component
// Exports: DecisionRequestCard, decisionQuestionOf, decisionRawAnswerOf

import type {
  DecisionRequestedActivityPayload,
  DecisionResolverKind,
  DecisionSettledActivityPayload,
  DecisionSpec,
  DecisionValue,
  UserInputQuestion,
} from "@synara/contracts";
import { describeDecisionValue } from "@synara/shared/decisions/describe";
import { normalizeAnswer } from "@synara/shared/decisions/normalize";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "~/i18n";
import { resolveDecisionMutationOptions } from "~/lib/serverReactQuery";
import {
  setPendingUserInputCustomAnswer,
  togglePendingUserInputOptionSelection,
  type PendingUserInputDraftAnswer,
} from "../../pendingUserInput";
import type { WorkLogDecisionRequest } from "../../workLog";
import { Button } from "../ui/button";
import { ProposalCardFrame } from "../ui/proposal-card";
import { Textarea } from "../ui/textarea";
import {
  DecisionValueEditor,
  initialDecisionRaw,
  isEditorSpec,
  splitTotal,
} from "./DecisionValueEditor";
import { UserInputQuestionForm } from "./UserInputQuestionForm";

type Translate = ReturnType<typeof useTranslation>["t"];

// `splitRecommendedOptionLabel` turns this suffix into the form's "Recommended" badge.
const RECOMMENDED_SUFFIX = " (Recommended)";

// Product names stay untranslated.
const RESOLVER_NAMES: Record<Exclude<DecisionResolverKind, "human">, string> = {
  jev: "Jev",
  openai: "OpenAI",
  "custom-http": "HTTP",
  rule: "Rule",
};

function recommendedIds(recommendation: DecisionValue | undefined): ReadonlySet<string> {
  switch (recommendation?.type) {
    case "single_choice":
      return new Set(recommendation.optionId === undefined ? [] : [recommendation.optionId]);
    case "multi_choice":
      return new Set(recommendation.optionIds);
    case "boolean":
      return new Set([String(recommendation.value)]);
    case "scale":
      return new Set([String(recommendation.level)]);
    default:
      return new Set();
  }
}

/**
 * The choice types as one question of the shared question form: option ids
 * become option values, so a label never decides what is sent. Null for the
 * types the form cannot express.
 */
export function decisionQuestionOf(
  request: Pick<DecisionRequestedActivityPayload, "decisionId" | "question" | "spec"> & {
    readonly recommendation?: DecisionValue | undefined;
  },
  t: Translate,
): UserInputQuestion | null {
  const { spec } = request;
  const recommended = recommendedIds(request.recommendation);
  const option = (value: string, label: string, description?: string) => ({
    value,
    label: recommended.has(value) ? `${label}${RECOMMENDED_SUFFIX}` : label,
    // The form hides a description that repeats the label.
    description: description ?? label,
  });
  const base = { id: request.decisionId, header: t("chat:decisionCard_title") };
  switch (spec.type) {
    case "single_choice":
    case "multi_choice":
      return {
        ...base,
        question: request.question,
        options: spec.options.map((entry) =>
          option(entry.id, entry.label, entry.description ?? entry.criteria),
        ),
        multiSelect: spec.type === "multi_choice",
        allowCustomAnswer: spec.type === "single_choice" && spec.allowOther === true,
      };
    case "boolean":
      return {
        ...base,
        question: request.question,
        options: [
          option("true", t("chat:decisionCard_yes"), spec.trueCriteria),
          option("false", t("chat:decisionCard_no"), spec.falseCriteria),
        ],
        multiSelect: false,
        allowCustomAnswer: false,
      };
    case "scale":
      return {
        ...base,
        question: request.question,
        options: Array.from({ length: spec.levels }, (_, index) =>
          option(
            String(index + 1),
            String(index + 1),
            t("chat:decisionCard_scaleLevel", { level: index + 1, levels: spec.levels }),
          ),
        ),
        multiSelect: false,
        allowCustomAnswer: false,
      };
    default:
      return null;
  }
}

/** The form draft as the raw answer `normalizeAnswer` expects for the spec. */
export function decisionRawAnswerOf(
  spec: DecisionSpec,
  draft: PendingUserInputDraftAnswer | undefined,
): unknown {
  const selected = draft?.selectedOptionLabels ?? [];
  const custom = draft?.customAnswer?.trim() ?? "";
  switch (spec.type) {
    case "single_choice":
      return spec.allowOther && custom ? { other: custom } : selected[0];
    case "multi_choice":
      return selected;
    case "boolean":
      return selected[0] === undefined ? undefined : selected[0] === "true";
    case "scale":
      return selected[0] === undefined ? undefined : Number(selected[0]);
    default:
      return undefined;
  }
}

function rpcErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

function errorText(error: unknown, t: Translate): string {
  switch (rpcErrorCode(error)) {
    case "already_resolved":
      return t("chat:decisionCard_alreadyResolved");
    case "expired":
      return t("chat:decisionCard_expiredError");
    case "invalid_answer":
      return t("chat:decisionCard_invalidAnswer");
    default:
      return error instanceof Error && error.message
        ? error.message
        : t("chat:decisionCard_sendFailed");
  }
}

function outcomeText(
  spec: DecisionSpec,
  settlement: DecisionSettledActivityPayload,
  t: Translate,
): string {
  const answer = settlement.value ? describeDecisionValue(spec, settlement.value) : "";
  switch (settlement.status) {
    case "resolved":
      return settlement.resolvedByKind === undefined || settlement.resolvedByKind === "human"
        ? t("chat:decisionCard_resolvedByYou", { answer })
        : t("chat:decisionCard_resolvedBy", {
            answer,
            resolver: RESOLVER_NAMES[settlement.resolvedByKind],
          });
    case "provisional":
      return settlement.fromRecommendation
        ? t("chat:decisionCard_provisionalRecommendation", { answer })
        : t("chat:decisionCard_provisional", { answer });
    case "expired":
      return t("chat:decisionCard_expired");
    case "failed":
      return t("chat:decisionCard_failed");
  }
}

/**
 * A decision waiting for a person, in the thread of the agent that asked (or, for a
 * bound bot, the card thread the owner picked; DEC-21). The
 * question, context and recommendation are the agent's own text, shown as text.
 * The first answer wins on the server; a later one gets `already_resolved`.
 */
export function DecisionRequestCard({ decision }: { decision: WorkLogDecisionRequest }) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const mutation = useMutation(resolveDecisionMutationOptions({ queryClient }));
  const [draft, setDraft] = useState<PendingUserInputDraftAnswer | undefined>(undefined);
  const { request } = decision;
  const { spec } = request;
  // Percent, split, number, ranking and structured answers (DEC-20).
  const [editorRaw, setEditorRaw] = useState<unknown>(() =>
    isEditorSpec(spec) ? initialDecisionRaw(spec, request.recommendation) : undefined,
  );

  // The settlement activity can lag the answer; the RPC result closes the card first.
  const answered = mutation.data?.decision;
  const settlement: DecisionSettledActivityPayload | undefined =
    decision.settlement ??
    (answered && answered.status !== "pending"
      ? {
          decisionId: answered.decisionId,
          status: answered.status,
          ...(answered.value ? { value: answered.value } : {}),
          ...(answered.resolvedBy ? { resolvedByKind: answered.resolvedBy.kind } : {}),
        }
      : undefined);
  const refusal = rpcErrorCode(mutation.error);
  const closedByRefusal = refusal === "already_resolved" || refusal === "expired";
  // A provisional answer stands until the person answers.
  const open =
    !closedByRefusal && (settlement === undefined || settlement.status === "provisional");

  const question = decisionQuestionOf(request, t);
  const raw = question ? decisionRawAnswerOf(spec, draft) : editorRaw;
  const answer = normalizeAnswer(spec, raw);
  // normalizeAnswer rescales a split that is close to 100; a person must hit 100 exactly.
  const value =
    answer.ok && (spec.type !== "weighted_split" || splitTotal(raw) === 100) ? answer.value : null;
  const disabled = mutation.isPending || !open;
  const send = () => {
    if (value === null || disabled) return;
    mutation.mutate({ decisionId: request.decisionId, value });
  };
  const recommendation =
    request.recommendation === undefined
      ? null
      : describeDecisionValue(spec, request.recommendation);

  return (
    <ProposalCardFrame
      ariaLabel={t("chat:decisionCard_label")}
      header={
        <div className="space-y-1">
          <span className="text-ui-lg font-semibold">{t("chat:decisionCard_title")}</span>
          {request.requestedByBot ? (
            <p className="text-ui-sm text-muted-foreground" dir="auto">
              {t("chat:decisionCard_requestedByBot", { agent: request.requestedByBot })}
            </p>
          ) : null}
          {!open ? (
            <p className="text-ui leading-snug" dir="auto">
              {request.question}
            </p>
          ) : null}
        </div>
      }
      pending={open}
      {...(request.context
        ? {
            summary: (
              <span className="whitespace-pre-wrap [overflow-wrap:anywhere]" dir="auto">
                {request.context}
              </span>
            ),
          }
        : {})}
      actions={
        <Button size="sm" disabled={disabled || value === null} onClick={send}>
          {mutation.isPending ? t("chat:submitting") : t("chat:sendAnswer")}
        </Button>
      }
      outcome={settlement ? outcomeText(spec, settlement, t) : errorText(mutation.error, t)}
      error={mutation.isError && !closedByRefusal ? errorText(mutation.error, t) : null}
    >
      {open && settlement?.status === "provisional" ? (
        <p className="mt-3 text-ui-sm text-muted-foreground">{outcomeText(spec, settlement, t)}</p>
      ) : null}
      {open && recommendation ? (
        <p className="mt-3 text-ui-sm text-muted-foreground" dir="auto">
          {request.why
            ? t("chat:decisionCard_recommendationWhy", { answer: recommendation, why: request.why })
            : t("chat:decisionCard_recommendation", { answer: recommendation })}
        </p>
      ) : null}
      {open && question ? (
        <form
          className="mt-3"
          aria-label={t("chat:decisionCard_label")}
          onSubmit={(event) => {
            event.preventDefault();
            event.stopPropagation();
            send();
          }}
        >
          <UserInputQuestionForm
            questions={[question]}
            answers={draft ? { [question.id]: draft } : {}}
            questionIndex={0}
            submissionVersion={0}
            isResponding={disabled}
            autoAdvance={false}
            keyboardShortcuts="local"
            onToggleOption={(_questionId, optionValue) => {
              const next = togglePendingUserInputOptionSelection(question, draft, optionValue);
              setDraft(next);
              return next;
            }}
            onAdvance={send}
            onPrevious={() => {}}
          >
            {question.allowCustomAnswer ? (
              <Textarea
                className="mt-2"
                aria-label={t("chat:decisionCard_other")}
                dir="auto"
                rows={2}
                maxLength={1_000}
                value={draft?.customAnswer ?? ""}
                disabled={disabled}
                placeholder={t("chat:orTypeYourOwnAnswer")}
                onChange={(event) =>
                  setDraft(setPendingUserInputCustomAnswer(draft, event.target.value))
                }
              />
            ) : null}
          </UserInputQuestionForm>
        </form>
      ) : null}
      {open && question === null && isEditorSpec(spec) ? (
        <div className="mt-3" dir="auto">
          <p className="mb-2 text-ui-lg font-medium leading-snug">{request.question}</p>
          <DecisionValueEditor
            spec={spec}
            recommendation={request.recommendation}
            disabled={disabled}
            raw={editorRaw}
            fits={answer.ok}
            onChange={setEditorRaw}
          />
        </div>
      ) : null}
    </ProposalCardFrame>
  );
}
