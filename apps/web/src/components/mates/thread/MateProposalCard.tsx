// FILE: MateProposalCard.tsx
// Purpose: An agent's proposal for one new mate, shown for the user's approval: the face it will
//          get, its name and role, why the agent proposes it, what it does (its instructions),
//          where it works, the engines of its chat and its tasks, and whether it starts work on
//          its own. Create mate / Not now answer it through mates.cardAction; Not now folds it to
//          one quiet line. Rendered by MatesCards for a single-draft `mate-proposal` card.
// Layer: SynMate thread UI
// Exports: MateProposalCard

import type { MateCard, MateDraft, ModelSelection } from "@synara/contracts";
import { ProjectId, PROVIDER_DISPLAY_NAMES } from "@synara/contracts";
import { formatModelDisplayName } from "@synara/shared/model";
import { useState, type ReactNode } from "react";

import { ProviderIcon } from "~/components/ProviderIcon";
import { useTranslation } from "~/i18n";
import { useStore } from "~/store";

import { MateFace } from "../MateFace";
import { CapsuleButton, Chip, IconButton } from "../kit/controls";
import { InlineText } from "./ChoiceParts";

/** The face's size at the top of the card. */
const PROPOSAL_FACE = 44;
/** Instructions longer than this fold behind Show more. */
const INSTRUCTIONS_FOLD_LENGTH = 280;

function EngineValue({ selection }: { readonly selection: ModelSelection }) {
  const provider = PROVIDER_DISPLAY_NAMES[selection.provider] ?? selection.provider;
  const model = formatModelDisplayName(selection.model) ?? selection.model;
  return (
    <span className="mate-proposal__engine">
      <ProviderIcon provider={selection.provider} className="mate-proposal__engine-icon" />
      <span className="mate-proposal__engine-text">
        {provider} · {model}
      </span>
    </span>
  );
}

function Fact({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    <div className="mate-proposal__fact">
      <dt className="mate-proposal__label">{label}</dt>
      <dd className="mate-proposal__value">{children}</dd>
    </div>
  );
}

/** Where it works: every project, or the named ones, then its path globs. */
function ScopeValue({ scope }: { readonly scope: MateDraft["scope"] }) {
  const { t } = useTranslation();
  const projects = useStore((store) => store.projects);
  const names =
    scope.projects === "all"
      ? [t("mates:proposalAllProjects")]
      : scope.projects.map(
          (projectId) => projects.find((project) => project.id === projectId)?.name ?? projectId,
        );
  return (
    <span className="mate-proposal__chips">
      {names.map((name) => (
        <Chip key={name} tone="muted">
          {name}
        </Chip>
      ))}
      {scope.paths.map((path) => (
        <Chip key={path} tone="active">
          {path}
        </Chip>
      ))}
    </span>
  );
}

export function MateProposalCard({
  card,
  draft,
  state,
  pending,
  onAnswer,
}: {
  readonly card: MateCard;
  readonly draft: MateDraft;
  /** `open`: waiting for an answer here. `readonly`: waiting, but not answerable from this view.
   * `dismissed`: answered Not now. */
  readonly state: "open" | "readonly" | "dismissed";
  /** The option being sent, while it is in flight. */
  readonly pending: string | null;
  readonly onAnswer: (optionId: string, label: string) => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const create = card.options.find((option) => option.tone === "primary");
  const dismiss = card.options.find((option) => option.tone === "dismiss");
  const face = draft.mascot
    ? {
        id: ProjectId.makeUnsafe(`proposal:${card.id}`),
        kind: "mate" as const,
        mascot: draft.mascot,
      }
    : null;
  const instructions = draft.instructions?.trim() ?? "";
  const folds = instructions.length > INSTRUCTIONS_FOLD_LENGTH;

  const open = state === "open";
  if (state === "dismissed") {
    // Answered Not now: one quiet line.
    return (
      <article className="choice choice--done mate-proposal mate-proposal--done">
        <div className="mate-proposal__hero">
          <MateFace mate={face} size={28} still />
          <span className="mate-proposal__identity">
            <span className="mate-proposal__name">{draft.name}</span>
            {draft.role ? <span className="mate-proposal__role">{draft.role}</span> : null}
          </span>
          <Chip tone="muted">{t("mates:proposalNotCreated")}</Chip>
        </div>
      </article>
    );
  }

  return (
    <article
      className="choice mate-proposal"
      aria-label={t("mates:proposalAria", { name: draft.name })}
    >
      <div className="mate-proposal__hero">
        <MateFace mate={face} size={PROPOSAL_FACE} mood="happy" />
        <span className="mate-proposal__identity">
          <span className="mate-proposal__eyebrow">{t("mates:proposalEyebrow")}</span>
          <span className="mate-proposal__name">{draft.name}</span>
          {draft.role ? <span className="mate-proposal__role">{draft.role}</span> : null}
        </span>
        {dismiss && open ? (
          <IconButton
            icon="close"
            kind="ghost"
            className="choice__close"
            label={dismiss.label}
            disabled={pending !== null}
            onClick={() => onAnswer(dismiss.id, dismiss.label)}
          />
        ) : null}
      </div>
      {card.body ? (
        <p className="mate-proposal__reason">
          <InlineText text={card.body} />
        </p>
      ) : null}
      {instructions ? (
        <section className="mate-proposal__section">
          <h4 className="mate-proposal__label">{t("mates:proposalWhatItDoes")}</h4>
          <p
            className={
              folds && !expanded
                ? "mate-proposal__instructions mate-proposal__instructions--folded"
                : "mate-proposal__instructions"
            }
          >
            {instructions}
          </p>
          {folds ? (
            <button
              type="button"
              className="mate-proposal__more"
              onClick={() => setExpanded((value) => !value)}
            >
              {expanded ? t("mates:proposalShowLess") : t("mates:proposalShowMore")}
            </button>
          ) : null}
        </section>
      ) : null}
      <dl className="mate-proposal__facts">
        {draft.modelSelection ? (
          <Fact label={t("mates:proposalChatModel")}>
            <EngineValue selection={draft.modelSelection} />
          </Fact>
        ) : null}
        <Fact label={t("mates:proposalTaskModel")}>
          {draft.taskModelSelection ? (
            <EngineValue selection={draft.taskModelSelection} />
          ) : (
            <span className="mate-proposal__quiet">{t("mates:proposalTaskModelSame")}</span>
          )}
        </Fact>
        <Fact label={t("mates:proposalWorksOn")}>
          <ScopeValue scope={draft.scope} />
        </Fact>
        <Fact label={t("mates:proposalStarts")}>
          <span className="mate-proposal__quiet">
            {draft.autonomy === "ask"
              ? t("mates:proposalStartsAsk")
              : t("mates:proposalStartsAuto")}
          </span>
        </Fact>
      </dl>
      {open ? (
        <div className="mate-proposal__foot">
          {dismiss ? (
            <CapsuleButton
              kind="normal"
              small
              disabled={pending !== null}
              onClick={() => onAnswer(dismiss.id, dismiss.label)}
            >
              {t("mates:proposalNotNow")}
            </CapsuleButton>
          ) : null}
          {create ? (
            <CapsuleButton
              kind="primary"
              small
              disabled={pending !== null}
              onClick={() => onAnswer(create.id, create.label)}
            >
              {pending === create.id ? t("mates:proposalCreating") : t("mates:proposalCreate")}
            </CapsuleButton>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
