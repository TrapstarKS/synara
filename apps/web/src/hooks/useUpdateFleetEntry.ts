// FILE: useUpdateFleetEntry.ts
// Purpose: Rail entry to the fleet update (UPD-28): reads every machine, plans, and runs the fleet.
// Layer: Web UI hook. Sidebar owns the rail click; this hook owns the dialog state and the run.
// Depends on: UPD-22 plan, UPD-23 sources, UPD-24/25/26 runner and persistence, UPD-21 local step.

import type { EnvironmentId } from "@synara/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { restartWithRunningChatsResume } from "~/components/RunningChatsQuitCoordinator";
import { LOCAL_ENVIRONMENT_API, getSharedPeerEnvironmentApi } from "~/lib/peers/environmentApi";
import { abortableWait, runLocalUpdateLast } from "~/lib/updateFleet/localStep";
import { saveFleetRun, toPersistedFleetRun } from "~/lib/updateFleet/persist";
import { planFleetUpdate, type FleetPlan } from "~/lib/updateFleet/plan";
import { createFleetRunEffects, runFleetUpdate, type FleetRunMode } from "~/lib/updateFleet/run";
import {
  collectFleetSources,
  defaultFleetSourceDeps,
  type FleetSourceDeps,
  type FleetSourcesSnapshot,
} from "~/lib/updateFleet/sources";

const EMPTY_PLAN: FleetPlan = {
  rows: [],
  skipped: [],
  restartingMachines: 0,
  runningThreads: 0,
  resumableThreads: 0,
  providerUpdateCount: 0,
};

function planOf(snapshot: FleetSourcesSnapshot): FleetPlan {
  return planFleetUpdate({ local: snapshot.local, machines: snapshot.machines });
}

export interface UpdateFleetEntry {
  readonly open: boolean;
  readonly plan: FleetPlan;
  readonly checkingMore: boolean;
  /** True from "Update" until the run settles; the rail does not start a second run meanwhile. */
  readonly running: boolean;
  readonly openDialog: () => void;
  readonly onOpenChange: (open: boolean) => void;
  readonly onUpdate: (mode: FleetRunMode) => void;
}

/**
 * `installLocal` is the Sidebar's direct install (FEAT-13 path); the fleet runs it last through
 * UPD-21. `sourceDeps` is injectable for tests; the default reads this window's registry.
 */
export function useUpdateFleetEntry(input: {
  readonly localLabel: string;
  readonly installLocal: () => void;
  readonly sourceDeps?: (localLabel: string) => FleetSourceDeps;
}): UpdateFleetEntry {
  const { localLabel, installLocal } = input;
  const sourceDeps = input.sourceDeps ?? defaultFleetSourceDeps;
  const [open, setOpen] = useState(false);
  const [plan, setPlan] = useState<FleetPlan>(EMPTY_PLAN);
  const [checkingMore, setCheckingMore] = useState(false);
  const [running, setRunning] = useState(false);
  const collectRef = useRef<AbortController | null>(null);
  const runRef = useRef<AbortController | null>(null);
  const snapshotRef = useRef<FleetSourcesSnapshot | null>(null);
  const installLocalRef = useRef(installLocal);
  useEffect(() => {
    installLocalRef.current = installLocal;
  }, [installLocal]);

  const stopCollecting = useCallback(() => {
    collectRef.current?.abort();
    collectRef.current = null;
  }, []);

  useEffect(
    () => () => {
      collectRef.current?.abort();
      runRef.current?.abort();
    },
    [],
  );

  const openDialog = useCallback(() => {
    if (runRef.current) return;
    stopCollecting();
    const controller = new AbortController();
    collectRef.current = controller;
    snapshotRef.current = null;
    setPlan(EMPTY_PLAN);
    setCheckingMore(true);
    setOpen(true);
    const apply = (snapshot: FleetSourcesSnapshot) => {
      if (controller.signal.aborted) return;
      snapshotRef.current = snapshot;
      setPlan(planOf(snapshot));
      setCheckingMore(snapshot.pending.length > 0);
    };
    void collectFleetSources(sourceDeps(localLabel), {
      signal: controller.signal,
      onUpdate: apply,
    }).then(apply);
  }, [localLabel, sourceDeps, stopCollecting]);

  const onOpenChange = useCallback(
    (next: boolean) => {
      setOpen(next);
      if (!next) stopCollecting();
    },
    [stopCollecting],
  );

  const onUpdate = useCallback(
    (mode: FleetRunMode) => {
      const snapshot = snapshotRef.current;
      const flavor = snapshot?.local.inventory?.flavor;
      if (!snapshot || !flavor || runRef.current) return;
      // Freeze the plan the owner confirmed; late answers no longer change what runs.
      stopCollecting();
      const runPlan = planOf(snapshot);
      if (runPlan.rows.length === 0) return;
      const controller = new AbortController();
      runRef.current = controller;
      setRunning(true);
      setOpen(false);
      const effects = createFleetRunEffects({
        apiFor: (row) =>
          row.isLocal
            ? LOCAL_ENVIRONMENT_API
            : getSharedPeerEnvironmentApi(row.machine.id as EnvironmentId),
        callerFlavor: flavor,
        installLocal: (localMode, signal, onState) =>
          runLocalUpdateLast({
            mode: localMode,
            signal,
            effects: {
              install: () => installLocalRef.current(),
              restartWithResume: restartWithRunningChatsResume,
              ...(onState ? { onState } : {}),
            },
          }),
        wait: abortableWait,
      });
      void runFleetUpdate({
        plan: runPlan,
        mode,
        signal: controller.signal,
        effects,
        persist: (state) =>
          saveFleetRun(
            toPersistedFleetRun({ flavor, mode, plan: runPlan, state, now: Date.now() }),
          ),
      }).finally(() => {
        if (runRef.current === controller) runRef.current = null;
        setRunning(false);
      });
    },
    [stopCollecting],
  );

  return { open, plan, checkingMore, running, openDialog, onOpenChange, onUpdate };
}
