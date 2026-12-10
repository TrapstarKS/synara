// FILE: EnvironmentSubagentsSection.tsx
// Purpose: Compact Environment panel summary of the thread's subagents: a few glyph
//          avatars, how many are running, and how many are done. Clicking it opens the
//          full list in the right dock (SubagentsDockPane).
// Layer: Environment panel UI

import { SubagentAvatarStack } from "../SubagentAvatar";
import {
  ENVIRONMENT_ROW_CLASS_NAME,
  EnvironmentRowBody,
  EnvironmentSectionDivider,
  EnvironmentSectionLabel,
} from "./EnvironmentRow";
import {
  describeEnvironmentSubagentRoster,
  type EnvironmentSubagentRoster,
} from "./EnvironmentSubagentsSection.logic";
import { useTranslation } from "~/i18n";

const SUMMARY_AVATAR_LIMIT = 3;

export function EnvironmentSubagentsSection({
  roster,
  onOpenList,
}: {
  readonly roster: EnvironmentSubagentRoster;
  readonly onOpenList: () => void;
}) {
  const { t } = useTranslation();

  const { active, previous } = roster;
  const total = active.length + previous.length;
  // No subagents yet: hide the whole section instead of showing an empty header row.
  if (total === 0) {
    return null;
  }

  // Live agents lead the stack; with none running, the most recent finished ones stand in.
  const avatars = (active.length > 0 ? active : previous).slice(0, SUMMARY_AVATAR_LIMIT);
  const { label, doneLabel } = describeEnvironmentSubagentRoster(roster, t);

  return (
    <>
      <EnvironmentSectionDivider />
      <div className="flex flex-col gap-0.5" data-testid="environment-subagents-section">
        <EnvironmentSectionLabel>{t("chat:subagents")}</EnvironmentSectionLabel>
        <button
          type="button"
          className={ENVIRONMENT_ROW_CLASS_NAME}
          aria-label={t("chat:openSubagents", {
            value0: [label, doneLabel].filter(Boolean).join(", "),
          })}
          onClick={onOpenList}
        >
          <EnvironmentRowBody
            compact
            icon={<SubagentAvatarStack items={avatars} />}
            label={label}
            trailing={doneLabel ? <span className="text-muted-foreground">{doneLabel}</span> : null}
          />
        </button>
      </div>
    </>
  );
}
