// FILE: GroupRoutinesSection.tsx
// Purpose: Show this bot's existing routines and link to the shared Automations flow.
// Layer: Group settings UI
// Exports: GroupRoutinesSection

import type { ProjectId, ThreadId } from "@synara/contracts";
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";

import { GroupAutomationsSection } from "~/components/chat/project/GroupOverview";
import { Button } from "~/components/ui/button";
import { collectGroupAutomations } from "~/components/chat/project/groupOverview.logic";
import { useAutomations, automationQueryKey } from "~/routes/-automations.shared";
import { useTranslation } from "~/i18n";

export function GroupRoutinesSection(props: {
  readonly projectId: ProjectId;
  readonly memberThreadIds: ReadonlySet<ThreadId>;
  readonly onOpenAutomation: (automationId: string) => void;
  readonly onNavigateToAutomations: () => void;
}) {
  const { t } = useTranslation();
  const automations = useAutomations();
  const queryClient = useQueryClient();
  const queryState = queryClient.getQueryState(automationQueryKey);
  const definitions = collectGroupAutomations({
    definitions: automations.data.definitions,
    groupProjectId: props.projectId,
    memberThreadIds: props.memberThreadIds,
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-ui-sm text-muted-foreground">{t("bots:routinesIntro")}</p>
        <Link
          to="/automations"
          onClick={props.onNavigateToAutomations}
          className="rounded-md text-ui-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          {t("bots:manageRoutines")}
        </Link>
      </div>
      {queryState?.status === "error" ? (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 py-2">
          <p className="text-ui-sm text-destructive">{t("bots:routinesLoadError")}</p>
          <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={() => void automations.refetch()}
          >
            {t("bots:tryAgain")}
          </Button>
        </div>
      ) : (
        <GroupAutomationsSection
          definitions={definitions}
          automations={automations}
          onOpenAutomation={props.onOpenAutomation}
        />
      )}
    </div>
  );
}
