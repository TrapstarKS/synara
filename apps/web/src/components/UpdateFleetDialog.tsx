// FILE: UpdateFleetDialog.tsx
// Purpose: "Update N computers?" confirmation for the fleet update (UPD-27).
// Layer: Presentation only. The plan comes from planFleetUpdate (UPD-22); the caller runs the
// plan and mode passed to onUpdate (`startFleetUpdate`, UPD-36). Each row can be left out
// (D-113), and only the owner gets "Update now", which interrupts running threads (D-109).
// Every label and version shown here came from another machine and is displayed as data only.

import { PROVIDER_DISPLAY_NAMES } from "@synara/contracts";
import { useId, useState } from "react";

import { useTranslation } from "~/i18n";
import { cn } from "~/lib/utils";
import {
  excludeFleetMachines,
  type FleetPlan,
  type FleetPlanRow,
  type FleetSkipReason,
} from "~/lib/updateFleet/plan";
import { DEFAULT_FLEET_RUN_MODE, type FleetRunMode } from "~/lib/updateFleet/run";
import { Button } from "./ui/button";
import { Checkbox } from "./ui/checkbox";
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
  /**
   * "Update" asks for the per-machine idle wait (D-109); "Update now" for "now". `plan` leaves out
   * the rows the owner unchecked.
   */
  readonly onUpdate: (input: { readonly mode: FleetRunMode; readonly plan: FleetPlan }) => void;
  /** Only the owner may interrupt running threads (D-109); false hides "Update now". */
  readonly canUpdateNow?: boolean;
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
  const {
    open,
    onOpenChange,
    plan: fullPlan,
    checkingMore,
    onUpdate,
    starting = false,
    canUpdateNow = false,
  } = props;
  const { t } = useTranslation();
  const [skippedOpen, setSkippedOpen] = useState(false);
  const [excluded, setExcluded] = useState<ReadonlySet<string>>(() => new Set());
  const [wasOpen, setWasOpen] = useState(open);
  const skippedId = useId();

  // Each opening starts with every machine checked.
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open && excluded.size > 0) setExcluded(new Set());
  }

  const plan = excludeFleetMachines(fullPlan, excluded);
  const count = plan.rows.length;
  const target = sharedTargetVersion(plan.rows);
  const setIncluded = (machineId: string, included: boolean) =>
    setExcluded((current) => {
      const next = new Set(current);
      if (included) next.delete(machineId);
      else next.add(machineId);
      return next;
    });

  let updateNowLabel: string;
  if (plan.runningThreads === 0) {
    updateNowLabel = t("workspace:updateFleet_updateNow");
  } else if (plan.resumableThreads === 0) {
    updateNowLabel = t("workspace:updateFleet_updateNowInterrupts", {
      count: plan.runningThreads,
    });
  } else {
    updateNowLabel = t("workspace:updateFleet_updateNowInterruptsResume", {
      count: plan.runningThreads,
      resume: plan.resumableThreads,
    });
  }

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
  // Before any row arrives the title says it is still checking, never a premature "Nothing to update".
  const checkingTitle = checkingMore && fullPlan.rows.length === 0;
  if (checkingMore && !checkingTitle) subtitle.push(t("workspace:updateFleet_checkingMore"));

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
            {checkingTitle
              ? t("workspace:updateFleet_checkingMore")
              : count === 0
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
          {fullPlan.rows.length > 0 ? (
            <table className="w-full border-collapse text-left text-ui-sm">
              <caption className="sr-only">{t("workspace:updateFleet_tableCaption")}</caption>
              <thead className="text-muted-foreground">
                <tr className="border-b border-[color:var(--color-border-light)]">
                  <th scope="col" className="w-0 py-1.5 pe-2 font-medium">
                    <span className="sr-only">{t("workspace:updateFleet_columnInclude")}</span>
                  </th>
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
                {fullPlan.rows.map((row) => {
                  const running = row.restarts
                    ? (row.machine.inventory?.activeThreadCount ?? 0)
                    : 0;
                  const included = !excluded.has(row.machine.id);
                  return (
                    <tr
                      key={row.machine.id}
                      className={cn(
                        "border-b border-[color:var(--color-border-light)] align-top last:border-b-0",
                        !included && "text-muted-foreground",
                      )}
                    >
                      <td className="py-2 pe-2">
                        <Checkbox
                          checked={included}
                          disabled={starting}
                          aria-label={t("workspace:updateFleet_includeMachine", {
                            machine: row.machine.label,
                          })}
                          onCheckedChange={(checked) => setIncluded(row.machine.id, checked)}
                        />
                      </td>
                      <th
                        scope="row"
                        className={cn("py-2 pe-3 font-medium", included && "text-foreground")}
                      >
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
          {canUpdateNow && plan.restartingMachines > 0 ? (
            <Button
              variant="outline"
              size="sm"
              disabled={count === 0 || starting}
              data-testid="update-fleet-update-now"
              onClick={() => onUpdate({ mode: "now", plan })}
            >
              {updateNowLabel}
            </Button>
          ) : null}
          <Button
            size="sm"
            disabled={count === 0 || starting}
            onClick={() => onUpdate({ mode: DEFAULT_FLEET_RUN_MODE, plan })}
          >
            {t("workspace:updateFleet_update")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
