// FILE: SubagentTooltipContent.tsx
// Purpose: Hover/focus card for a subagent strip row: full name, provider, model, effort,
// speed, status, folder/branch and latest activity, all as plain text.
// Layer: Chat composer UI
// Exports: SubagentTooltipContent

import { useTranslation } from "~/i18n";
import { buildSubagentTooltipModel, type SubagentTooltipSource } from "~/lib/subagentPresentation";

// Mounted only while the tooltip is open, so the model is built on open rather
// than on every streamed token that re-renders the strip.
export function SubagentTooltipContent({
  item,
}: {
  item: SubagentTooltipSource & { fullLabel: string };
}) {
  const { t } = useTranslation();
  const model = buildSubagentTooltipModel(item);
  const rows: Array<[string, string | undefined]> = [
    [t("workspace:models_customModelProvider"), model.provider],
    [t("chat:detail_model"), model.model],
    [t("chat:traitsPicker_effort"), model.effort],
    [
      t("chat:traitsPicker_speed"),
      model.speed === "ultrafast"
        ? t("chat:traitsPicker_ultrafast")
        : model.speed === "fast"
          ? t("chat:traitsPicker_fast")
          : undefined,
    ],
    [t("chat:detail_status"), model.status],
    [t("workspace:folder"), model.cwd],
    [t("common:sessionStatus_branch"), model.branch],
  ];
  return (
    <div className="flex max-w-80 flex-col gap-1 py-0.5 text-left text-ui-sm">
      <div className="break-words font-medium text-foreground">{item.fullLabel}</div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
        {rows.map(([label, value]) =>
          value ? (
            <div key={label} className="contents">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="min-w-0 break-all text-foreground">{value}</dd>
            </div>
          ) : null,
        )}
      </dl>
      {model.latestActivity ? (
        <div className="min-w-0">
          <div className="text-ui-xs text-muted-foreground">{t("chat:lastActivity")}</div>
          <p className="break-words text-foreground">{model.latestActivity}</p>
        </div>
      ) : null}
    </div>
  );
}
