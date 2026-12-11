// FILE: GroupPausedBanner.tsx
// Purpose: Slim notice shown above the coordinator composer while its group is
//          paused; offers a one-click Resume that replays queued wakes server-side.
// Layer: Web component
// Exports: GroupPausedBanner

import type { ProjectId } from "@synara/contracts";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { useTranslation } from "~/i18n";
import { PausedNoticeBanner } from "../PausedNoticeBanner";

export function GroupPausedBanner(props: {
  readonly projectId: ProjectId;
  readonly onResume: () => Promise<void>;
  /** A paired computer's Hub is resumed on that computer: the notice shows without the action. */
  readonly readOnly?: boolean;
}) {
  const { t } = useTranslation();

  const [busy, setBusy] = useState(false);
  return (
    <PausedNoticeBanner
      message={t("workspace:thisHubIsPaused")}
      action={
        props.readOnly ? undefined : (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            className="h-6 shrink-0 px-2 text-ui"
            aria-label={t("workspace:resumeHub2", { value0: props.projectId })}
            onClick={() => {
              setBusy(true);
              void props.onResume().finally(() => setBusy(false));
            }}
          >
            {t("chat:detail_resume")}
          </Button>
        )
      }
    />
  );
}
