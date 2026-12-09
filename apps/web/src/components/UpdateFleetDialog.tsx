// FILE: UpdateFleetDialog.tsx
// Purpose: "Update N computers?" confirmation for the fleet update (UPD-27).
// Layer: Presentation only. The plan comes from planFleetUpdate (UPD-22); the caller runs
// runFleetUpdate (UPD-24/25) with the mode passed to onUpdate. Every label and version shown here
// came from another machine and is displayed as data only.

import { PROVIDER_DISPLAY_NAMES } from "@synara/contracts";
import { useId, useState } from "react";

import { useTranslation } from "~/i18n";
import type { FleetPlan, FleetPlanRow, FleetSkipReason } from "~/lib/updateFleet/plan";
import { DEFAULT_FLEET_RUN_MODE, type FleetRunMode } from "~/lib/updateFleet/run";
import { Button } from "./ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "./ui/dialog";
import { DisclosureChevron } from "./ui/DisclosureChevron";
import { DisclosureRegion } from "./ui/DisclosureRegion";

export interface UpdateFleetDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly plan: FleetPlan;
  /** True while some machines are still being read ("Checking more…"). */
  readonly checkingMore: boolean;
  /** "Update" always asks for the per-machine idle wait (D-109); "now" is UPD-36. */
  readonly onUpdate: (mode: FleetRunMode) => void;
  /** Disables "Update" while the caller is starting the run. */
  readonly starting?: boolean;
}

function providerName(provider: string): string {
  return (PROVIDER_DISPLAY_NAMES as Readonly<Record<string, string>>)[provider] ?? provider;
}

/** The one version every host resolved, or null when they differ or only providers update. */
function sharedTargetVersion(rows: readonly FleetPlanRow[]): {
  version: string | null;
  count: number;
} {
  const versions = new Set<string>();
  for (const row of rows) if (row.appTargetVersion) versions.add(row.appTargetVersion);
  const [first] = versions;
  return { version: versions.size === 1 ? (first ?? null) : null, count: versions.size };
}

export function UpdateFleetDialog(props: UpdateFleetDialogProps) {
  const { open, onOpenChange, plan, checkingMore, onUpdate, starting = false } = props;
  const { t } = useTranslation();
  const [skippedOpen, setSkippedOpen] = useState(false);
  const skippedId = useId();

  const count = plan.rows.length;
  const target = sharedTargetVersion(plan.rows);

  const subtitle: string[] = [];
  if (target.version) {
    subtitle.push(t("workspace:updateFleet_subtitleVersion", { version: target.version }));
  } else if (target.count > 1) {
    subtitle.push(t("workspace:updateFleet_subtitleVersions", { count: target.count }));
  }
  if (plan.providerUpdateCount > 0) {
    subtitle.push(
      t("workspace:updateFleet_subtitleProviders", { count: plan.providerUpdateCount }),
    );
  }
  if (checkingMore) subtitle.push(t("workspace:updateFleet_checkingMore"));

  const skipReason = (reason: FleetSkipReason): string => {
    switch (reason) {
      case "offline":
        return t("workspace:updateFleet_skipOffline");
      case "other-channel":
        return t("workspace:updateFleet_skipOtherChannel");
      case "unsupported":
        return t("workspace:updateFleet_skipUnsupported");
      case "no-permission":
        return t("workspace:updateFleet_skipNoPermission");
      case "already-updating":
        return t("workspace:updateFleet_skipAlreadyUpdating");
      case "not-applied":
        return t("workspace:updateFleet_skipNotApplied");
      case "hub-only":
        return t("workspace:updateFleet_skipHubOnly");
    }
  };

  let footnote: string;
  if (plan.restartingMachines === 0) {
    footnote = t("workspace:updateFleet_footnoteNoRestart");
  } else if (plan.runningThreads === 0) {
    footnote = t("workspace:updateFleet_footnoteNoThreads");
  } else {
    footnote = t("workspace:updateFleet_footnoteWaits", { count: plan.runningThreads });
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>
            {count === 0
              ? t("workspace:updateFleet_titleNone")
              : t("workspace:updateFleet_title", { count })}
          </DialogTitle>
          {subtitle.length > 0 ? (
            <DialogDescription data-testid="update-fleet-subtitle">
              {subtitle.join(" · ")}
            </DialogDescription>
          ) : null}
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-3">
          {count > 0 ? (
            <table className="w-full border-collapse text-left text-ui-sm">
              <caption className="sr-only">{t("workspace:updateFleet_tableCaption")}</caption>
              <thead className="text-muted-foreground">
                <tr className="border-b border-[color:var(--color-border-light)]">
                  <th scope="col" className="py-1.5 pe-3 font-medium">
                    {t("workspace:updateFleet_columnMachine")}
                  </th>
                  <th scope="col" className="py-1.5 pe-3 font-medium">
                    {t("workspace:updateFleet_columnSynara")}
                  </th>
                  <th scope="col" className="py-1.5 pe-3 font-medium">
                    {t("workspace:updateFleet_columnProviders")}
                  </th>
                  <th scope="col" className="py-1.5 text-end font-medium">
                    {t("workspace:updateFleet_columnRunning")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {plan.rows.map((row) => {
                  const running = row.restarts
                    ? (row.machine.inventory?.activeThreadCount ?? 0)
                    : 0;
                  return (
                    <tr
                      key={row.machine.id}
                      className="border-b border-[color:var(--color-border-light)] align-top last:border-b-0"
                    >
                      <th scope="row" className="py-2 pe-3 font-medium text-foreground">
                        <span className="block break-words">{row.machine.label}</span>
                        {row.isLocal ? (
                          <span className="block font-normal text-muted-foreground text-ui-xs">
                            {t("workspace:updateFleet_thisComputer")}
                          </span>
                        ) : null}
                      </th>
                      <td className="py-2 pe-3">
                        {row.appTargetVersion ? (
                          <>
                            <span className="block tabular-nums">
                              {row.machine.inventory?.appVersion
                                ? t("workspace:updateFleet_versionChange", {
                                    from: row.machine.inventory.appVersion,
                                    to: row.appTargetVersion,
                                  })
                                : row.appTargetVersion}
                            </span>
                            {row.restartsLast ? (
                              <span className="block text-muted-foreground text-ui-xs">
                                {t("workspace:updateFleet_restartsLast")}
                              </span>
                            ) : null}
                          </>
                        ) : (
                          <span className="text-muted-foreground">
                            {t("workspace:updateFleet_appCurrent")}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pe-3">
                        {row.providers.length > 0 ? (
                          <ul>
                            {row.providers.map((provider) => (
                              <li key={provider.instanceId} className="tabular-nums">
                                {providerName(provider.provider)}
                                {provider.latestVersion ? (
                                  <span className="text-muted-foreground">
                                    {" "}
                                    {provider.latestVersion}
                                  </span>
                                ) : null}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <span className="text-muted-foreground">
                            {t("workspace:updateFleet_providersNone")}
                          </span>
                        )}
                      </td>
                      <td className="py-2 text-end tabular-nums">
                        {running > 0 ? (
                          t("workspace:updateFleet_running", { count: running })
                        ) : (
                          <span className="text-muted-foreground">
                            {t("workspace:updateFleet_runningNone")}
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          ) : null}

          {plan.skipped.length > 0 ? (
            <div>
              <button
                type="button"
                className="flex items-center gap-1 text-muted-foreground text-ui-sm hover:text-foreground"
                aria-expanded={skippedOpen}
                aria-controls={skippedId}
                onClick={() => setSkippedOpen((value) => !value)}
              >
                <DisclosureChevron open={skippedOpen} className="size-3.5" />
                {t("workspace:updateFleet_skipped", { count: plan.skipped.length })}
              </button>
              <DisclosureRegion open={skippedOpen}>
                <ul id={skippedId} className="flex flex-col gap-1 ps-5 pt-1.5 text-ui-sm">
                  {plan.skipped.map(({ machine, reason }) => (
                    <li key={machine.id}>
                      <span className="text-foreground">{machine.label}</span>
                      <span className="text-muted-foreground"> · {skipReason(reason)}</span>
                    </li>
                  ))}
                </ul>
              </DisclosureRegion>
            </div>
          ) : null}

          {count > 0 ? (
            <p className="text-muted-foreground text-ui-sm" data-testid="update-fleet-footnote">
              {footnote}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={() => onOpenChange(false)}>
            {t("common:form_cancel")}
          </Button>
          <Button
            size="sm"
            disabled={count === 0 || starting}
            onClick={() => onUpdate(DEFAULT_FLEET_RUN_MODE)}
          >
            {t("workspace:updateFleet_update")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
