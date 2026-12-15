// One server-owned loop, independent of renderer connections and status publications.
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { Clock, Effect } from "effect";

import { hasDesktopUpdateProviderWork, hasDesktopUpdateThreadWork } from "../desktopUpdateRpc";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine";
import { QueuedTurnPromotionRepository } from "../persistence/Services/QueuedTurnPromotions";
import { ServerSettingsService, type ServerSettingsShape } from "../serverSettings";
import { isAutomaticProviderInstance, providerAutoUpdatesEnabled } from "./Layers/ProviderHealth";
import { ProviderHealth, type ProviderHealthShape } from "./Services/ProviderHealth";
import { ProviderService } from "./Services/ProviderService";

const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1_000;

export function makeProviderAutoUpdateCheck(
  settings: Pick<ServerSettingsShape, "getSnapshot">,
  health: Pick<ProviderHealthShape, "updateProvider">,
  isBusy: Effect.Effect<boolean>,
) {
  // All admitted profiles for a given driver resolve the same host command.
  // Keep the cooldown across settings edits, failures and native no-op updates.
  const nextCheck = new Map<string, number>();
  return Effect.gen(function* () {
    const snapshot = yield* settings.getSnapshot;
    if (!providerAutoUpdatesEnabled(snapshot.settings)) return;
    const now = yield* Clock.currentTimeMillis;
    for (const instance of deriveProviderInstances(snapshot.settings)) {
      if (!isAutomaticProviderInstance(instance)) continue;
      const provider = instance.driver;
      if ((nextCheck.get(provider) ?? 0) > now) continue;
      if (yield* isBusy) return;
      // Work can begin while this check waits on the install lock or registry.
      // A busy deferral should retry on the next tick, without a six-hour delay.
      let deferred = false;
      const recheck = isBusy.pipe(
        Effect.tap((busy) =>
          Effect.sync(() => {
            deferred = busy;
          }),
        ),
      );
      nextCheck.set(provider, now + CHECK_INTERVAL_MS);
      yield* health
        .updateProvider(
          { provider, instanceId: instance.instanceId },
          { revision: snapshot.revision, isBusy: recheck },
        )
        .pipe(Effect.ignore);
      if (deferred) {
        nextCheck.delete(provider);
        return;
      }
    }
  }).pipe(Effect.catchCause(() => Effect.logWarning("Skipped automatic provider update check.")));
}

export const runProviderAutoUpdates = Effect.gen(function* () {
  const settings = yield* ServerSettingsService;
  const health = yield* ProviderHealth;
  const providers = yield* ProviderService;
  const engine = yield* OrchestrationEngineService;
  const queue = yield* QueuedTurnPromotionRepository;
  const isBusy = Effect.gen(function* () {
    const { threads } = yield* engine.getReadModel();
    if (threads.some(hasDesktopUpdateThreadWork)) return true;
    if ((yield* queue.listPendingThreadIds).length > 0) return true;
    return yield* hasDesktopUpdateProviderWork(
      yield* providers.listSessions(),
      threads.map((thread) => thread.id),
      providers.hasLiveRuntimeTasks,
      providers.listRetainedSessions,
    );
  }).pipe(Effect.catchCause(() => Effect.succeed(true)));

  const check = makeProviderAutoUpdateCheck(settings, health, isBusy);
  // Let startup recovery and the first interactive provider probes settle.
  // Busy work and newly enabled settings are reconsidered on the next tick.
  while (true) {
    yield* Effect.sleep("1 minute");
    yield* check;
  }
});
