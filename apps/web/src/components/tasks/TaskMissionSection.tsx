// FILE: TaskMissionSection.tsx
// Purpose: One mission in the Tasks list: a header with the mission's title and its counted
//          progress ("2/3"), folding its to-dos (open first, then the finished ones, faded)
//          over the shared disclosure motion, which already honors reduced motion.
// Layer: Tasks UI component
// Exports: TaskMissionSection

import type { ReactNode } from "react";

import { useTranslation } from "~/i18n";
import { DisclosureChevron } from "../ui/DisclosureChevron";
import { DisclosureRegion } from "../ui/DisclosureRegion";
import {
  formatMissionProgress,
  type TaskMissionSection as Section,
  type TaskRowModel,
} from "./tasks.logic";

export function TaskMissionSection({
  section,
  open,
  onToggle,
  renderRow,
}: {
  section: Section;
  open: boolean;
  onToggle: () => void;
  renderRow: (row: TaskRowModel) => ReactNode;
}) {
  const { t } = useTranslation();
  const { mission, rows, completed, progress } = section;
  const regionId = `task-mission-${mission.id}`;

  return (
    <section className="flex flex-col" aria-label={mission.title}>
      <h2 className="m-0 font-normal">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={regionId}
          onClick={onToggle}
          className="flex w-full min-w-0 items-center gap-1.5 rounded-md px-3 py-1.5 text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <span className="min-w-0 truncate text-ui font-medium text-foreground">
            {mission.title}
          </span>
          <span
            data-slot="mission-progress"
            aria-label={t("common:missionProgress", {
              value0: progress.completed,
              value1: progress.total,
            })}
            className="shrink-0 text-ui-sm text-muted-foreground tabular-nums"
          >
            {formatMissionProgress(progress)}
          </span>
          <DisclosureChevron open={open} className="ml-auto text-muted-foreground/58" />
        </button>
      </h2>
      <DisclosureRegion open={open}>
        <div id={regionId} className="flex flex-col gap-0.5 pt-0.5">
          {rows.length > 0 ? (
            <div role="list" aria-label={t("common:toDo")} className="flex flex-col gap-0.5">
              {rows.map(renderRow)}
            </div>
          ) : null}
          {completed.length > 0 ? (
            <div
              role="list"
              aria-label={t("git:detail_done")}
              className="flex flex-col gap-0.5 opacity-80"
            >
              {completed.map(renderRow)}
            </div>
          ) : null}
        </div>
      </DisclosureRegion>
    </section>
  );
}
