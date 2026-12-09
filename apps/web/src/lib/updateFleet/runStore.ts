// FILE: runStore.ts
// Purpose: The one fleet update running in this window (UPD-36): the dialog's caller starts it,
//   the global progress capsule (UPD-29) reads it, the result toast (UPD-30) fires when it ends.
// Layer: Web state. The run itself lives in `startFleetRunController`.
import { create } from "zustand";

import { toastManager } from "~/components/ui/toast";

import {
  startFleetRunController,
  type FleetRunController,
  type FleetRunControllerInput,
  type FleetRunView,
} from "./controller";
import type { FleetRunResultToast, PersistedFleetRun } from "./persist";

/** How long the finished capsule stays, so "N failed" and Retry remain reachable. */
export const FLEET_RESULT_CAPSULE_MS = 60_000;

export interface FleetRunSession {
  readonly id: number;
  readonly view: FleetRunView;
  /** Machine labels from the plan the owner confirmed. */
  readonly labels: Readonly<Record<string, string>>;
  readonly controller: FleetRunController;
  /** Rebuilds the run for what did not finish (UPD-25 `buildFleetRetry`); null hides Retry. */
  readonly retry: ((record: PersistedFleetRun) => void) | null;
}

export interface StartFleetUpdateInput extends Omit<
  FleetRunControllerInput,
  "onChange" | "showToast" | "labelOf"
> {
  readonly retry?: (record: PersistedFleetRun) => void;
  readonly showToast?: (toast: FleetRunResultToast) => void;
}

interface UpdateFleetRunState {
  readonly session: FleetRunSession | null;
}

export const useUpdateFleetRunStore = create<UpdateFleetRunState>()(() => ({ session: null }));

let nextSessionId = 1;
let clearTimer: ReturnType<typeof setTimeout> | null = null;

function cancelClearTimer() {
  if (clearTimer !== null) clearTimeout(clearTimer);
  clearTimer = null;
}

function showToastDefault(toast: FleetRunResultToast) {
  toastManager.add({ ...toast, data: { allowCrossThreadVisibility: true } });
}

/**
 * Starts the fleet update the owner confirmed. Returns false while another run is still going:
 * one fleet update at a time per window.
 */
export function startFleetUpdate(input: StartFleetUpdateInput): boolean {
  const current = useUpdateFleetRunStore.getState().session;
  if (current && !current.view.finished) return false;
  cancelClearTimer();

  const id = nextSessionId++;
  const labels: Record<string, string> = {};
  for (const row of input.plan.rows) labels[row.machine.id] = row.machine.label;
  const update = (view: FleetRunView) => {
    const session = useUpdateFleetRunStore.getState().session;
    if (session?.id !== id) return;
    useUpdateFleetRunStore.setState({ session: { ...session, view } });
    if (view.finished) {
      cancelClearTimer();
      clearTimer = setTimeout(() => dismissFleetRun(id), FLEET_RESULT_CAPSULE_MS);
    }
  };

  const pending: { view: FleetRunView | null } = { view: null };
  const controller = startFleetRunController({
    ...input,
    labelOf: (machineId) => labels[machineId] ?? null,
    showToast: input.showToast ?? showToastDefault,
    // The runner publishes its first state synchronously, before the session exists.
    onChange: (view) => {
      if (useUpdateFleetRunStore.getState().session?.id === id) update(view);
      else pending.view = view;
    },
  });
  useUpdateFleetRunStore.setState({
    session: {
      id,
      view: pending.view ?? {
        state: { machines: [] },
        starts: {},
        local: null,
        finished: false,
        result: null,
      },
      labels,
      controller,
      retry: input.retry ?? null,
    },
  });
  return true;
}

/** Hides the capsule of a finished run; a running one keeps it. */
export function dismissFleetRun(id?: number): void {
  const session = useUpdateFleetRunStore.getState().session;
  if (!session || (id !== undefined && session.id !== id) || !session.view.finished) return;
  cancelClearTimer();
  useUpdateFleetRunStore.setState({ session: null });
}

/** Retry from the capsule: closes this run and hands its result to the caller's retry. */
export function retryFleetRun(): void {
  const session = useUpdateFleetRunStore.getState().session;
  const result = session?.view.result ?? null;
  if (!session?.view.finished || !result || !session.retry) return;
  const { retry } = session;
  dismissFleetRun(session.id);
  retry(result);
}
