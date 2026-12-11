// FILE: controller.ts
// Purpose: Drives one fleet update from the dialog's choice to its result (UPD-36): runs
//   `runFleetUpdate`, keeps what the progress capsule needs (UPD-29), saves the run before this
//   app restarts (UPD-25) and shows the result toast once the run ends here (UPD-30).
// Layer: Web logic. Every effect is injected, so it is tested without React or a server.
import type { LocalUpdateStepState } from "./localStep";
import {
  buildFleetRunResultToast,
  clearFleetRun,
  saveFleetRun,
  toPersistedFleetRun,
  type FleetFlavor,
  type FleetRunResultToast,
  type PersistedFleetRun,
} from "./persist";
import type { FleetPlan } from "./plan";
import { nextFleetPhaseStarts, type FleetPhaseStarts } from "./progress";
import { runFleetUpdate, type FleetRunEffects, type FleetRunMode, type FleetRunState } from "./run";

/** What the capsule reads; `selectFleetProgress` turns it into "X of N" with the caller's clock. */
export interface FleetRunView {
  readonly state: FleetRunState;
  readonly starts: FleetPhaseStarts;
  /** This app's own step (idle wait, countdown), or null before it starts. */
  readonly local: LocalUpdateStepState | null;
  /** The run returned: every machine reached an end state or this app is restarting. */
  readonly finished: boolean;
  /** The saved shape of the final state, for Retry (UPD-25); null while running. */
  readonly result: PersistedFleetRun | null;
}

export interface FleetRunStorage {
  save(record: PersistedFleetRun): void;
  clear(flavor: FleetFlavor): void;
}

const defaultStorage: FleetRunStorage = { save: saveFleetRun, clear: clearFleetRun };

export interface FleetRunControllerInput {
  /** The plan after the owner's per-row choice (`excludeFleetMachines`). */
  readonly plan: FleetPlan;
  readonly mode: FleetRunMode;
  /** This app's flavor: the storage key of the saved run. */
  readonly flavor: FleetFlavor;
  readonly effects: FleetRunEffects;
  readonly onChange: (view: FleetRunView) => void;
  readonly showToast: (toast: FleetRunResultToast) => void;
  /** Display name for a machine id, from the current inventory. */
  readonly labelOf?: (machineId: string) => string | null;
  readonly storage?: FleetRunStorage;
}

export interface FleetRunController {
  /** "Later" on the countdown: this app keeps its download and does not restart. */
  later(): void;
  /** Stops waiting for running threads: this app restarts now and resumes them. */
  installNow(): void;
  /** Stops every step that has not started; a committed remote install cannot be undone. */
  cancel(): void;
  readonly done: Promise<FleetRunState>;
}

export function startFleetRunController(input: FleetRunControllerInput): FleetRunController {
  const { plan, mode, flavor, effects } = input;
  const storage = input.storage ?? defaultStorage;
  const run = new AbortController();
  const later = new AbortController();
  const installNow = new AbortController();
  let view: FleetRunView = {
    state: { machines: [] },
    starts: {},
    local: null,
    finished: false,
    result: null,
  };
  const publish = (next: Partial<FleetRunView>) => {
    view = { ...view, ...next };
    input.onChange(view);
  };

  const wrapped: FleetRunEffects = {
    ...effects,
    // "Later" ends only this app's step; the remotes already went through.
    installLocal: (localMode, signal, onState) =>
      effects.installLocal(
        localMode,
        AbortSignal.any([signal, later.signal]),
        (state) => {
          onState?.(state);
          publish({ local: state });
        },
        installNow.signal,
      ),
  };

  const record = (state: FleetRunState) =>
    toPersistedFleetRun({ flavor, mode, plan, state, now: effects.now() });

  const done = runFleetUpdate({
    plan,
    mode,
    signal: run.signal,
    effects: wrapped,
    onState: (state) =>
      publish({ state, starts: nextFleetPhaseStarts(view.starts, state, effects.now()) }),
    persist: (state) => storage.save(record(state)),
  }).then((final) => {
    const result = record(final);
    const toast = buildFleetRunResultToast(result, input.labelOf);
    if (toast) {
      // The result reached the owner here, so the next launch must not show it again.
      storage.clear(flavor);
      input.showToast(toast);
    }
    publish({ state: final, finished: true, result });
    return final;
  });

  return {
    later: () => later.abort(),
    installNow: () => installNow.abort(),
    cancel: () => run.abort(),
    done,
  };
}
