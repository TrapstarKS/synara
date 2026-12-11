// FILE: UpdateFleetProgressHost.tsx
// Purpose: Shows the fleet update progress capsule (UPD-29) while a run from the fleet dialog is
//          going, and for a short while after it ends so Retry stays reachable (UPD-36).
// Layer: Presentation. The run lives in `useUpdateFleetRunStore`; this only reads it.

import { useEffect, useState } from "react";

import { selectFleetProgress } from "~/lib/updateFleet/progress";
import { retryFleetRun, useUpdateFleetRunStore } from "~/lib/updateFleet/runStore";

import { UpdateFleetProgress } from "./UpdateFleetProgress";

/** Re-reads the clock so a machine crossing the 3 min "slow" line shows without a state change. */
const PROGRESS_TICK_MS = 5_000;

export function UpdateFleetProgressHost() {
  const session = useUpdateFleetRunStore((state) => state.session);
  const running = session !== null && !session.view.finished;
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!running) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), PROGRESS_TICK_MS);
    return () => clearInterval(timer);
  }, [running]);

  if (!session || session.view.state.machines.length === 0) return null;
  const { view, labels, controller } = session;
  const progress = selectFleetProgress({
    state: view.state,
    starts: view.starts,
    // A view newer than the last tick must never read as earlier than its own phase starts.
    now: Math.max(now, ...Object.values(view.starts).map((start) => start.at)),
    local: view.local,
  });

  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-4 z-50 flex justify-center px-4">
      <UpdateFleetProgress
        className="pointer-events-auto shadow-lg"
        progress={progress}
        machineLabel={(machineId) => labels[machineId] ?? machineId}
        onLater={controller.later}
        onInstallNow={controller.installNow}
        {...(session.retry ? { onRetry: retryFleetRun } : {})}
      />
    </div>
  );
}
