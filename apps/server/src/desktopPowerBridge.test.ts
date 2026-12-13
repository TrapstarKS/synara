import { ThreadId, TurnId } from "@synara/contracts";
import { Effect, Option, Stream } from "effect";
import { describe, expect, it, vi } from "vitest";

import { desktopPowerNotices, reconcileOnDesktopWake } from "./desktopPowerBridge";
import { ProjectionPendingInteractionRepository } from "./persistence/Services/ProjectionPendingInteractions";
import { ProviderSessionRuntimeRepository } from "./persistence/Services/ProviderSessionRuntime";
import { OrchestrationEngineService } from "./orchestration/Services/OrchestrationEngine";
import { ProjectionSnapshotQuery } from "./orchestration/Services/ProjectionSnapshotQuery";
import { ProviderCommandReactor } from "./orchestration/Services/ProviderCommandReactor";
import { reconcileOrphanedTurns } from "./orchestration/startupTurnReconciliation";

const BEFORE_SLEEP = "2026-06-13T09:00:00.000Z";
const FAR_FUTURE = "2999-01-01T00:00:00.000Z";

const runningThread = (id: string, updatedAt: string) => ({
  id: ThreadId.makeUnsafe(id),
  runtimeMode: "full-access" as const,
  updatedAt,
  session: {
    threadId: ThreadId.makeUnsafe(id),
    status: "running" as const,
    providerName: "codex",
    runtimeMode: "full-access" as const,
    activeTurnId: TurnId.makeUnsafe(`${id}-turn`),
    lastError: null,
    updatedAt,
  },
  latestTurn: { state: "running" as const },
  activities: [],
  messages: [],
  hasPendingApprovals: false,
  hasPendingUserInput: false,
});

/** Fires the given IPC messages once the bridge subscribes, like the desktop parent would. */
const fakeParent = (messages: ReadonlyArray<unknown>) => ({
  on: vi.fn((_event: "message", listener: (raw: unknown) => void) => {
    queueMicrotask(() => messages.forEach(listener));
  }),
  removeListener: vi.fn(),
  channel: { unref: vi.fn() },
});

describe("reconcileOnDesktopWake", () => {
  it("settles a turn orphaned by sleep exactly once and never resends", async () => {
    // orphan: runtime died in sleep. live: provider still owns it. fresh: touched after wake.
    const threads = [
      runningThread("orphan", BEFORE_SLEEP),
      runningThread("live", BEFORE_SLEEP),
      runningThread("fresh", FAR_FUTURE),
    ];
    const dispatched: Array<{ type: string; threadId: string }> = [];
    const dispatch = vi.fn((command: { type: string; threadId: ThreadId; session?: unknown }) =>
      Effect.sync(() => {
        dispatched.push({ type: command.type, threadId: command.threadId });
        // The projection settles the thread, as the real session-set handler does.
        const index = threads.findIndex((thread) => thread.id === command.threadId);
        if (command.type === "thread.session.set" && index >= 0) {
          threads[index] = {
            ...threads[index]!,
            session: command.session as (typeof threads)[number]["session"],
            latestTurn: { state: "interrupted" } as never,
          };
        }
      }),
    );
    const parent = fakeParent([
      { type: "synara:desktop-power", state: "suspend" },
      { type: "synara:desktop-power", state: "bogus" },
      "not a notice",
      { type: "synara:desktop-power", state: "resume" },
      { type: "synara:desktop-power", state: "resume" },
    ]);
    const cutoffs: string[] = [];

    await Effect.runPromise(
      reconcileOnDesktopWake({
        notices: desktopPowerNotices(parent).pipe(Stream.take(3)),
        reconcile: (touchedBefore) => {
          cutoffs.push(touchedBefore);
          return reconcileOrphanedTurns({ touchedBefore });
        },
      }).pipe(
        Effect.provideService(ProviderCommandReactor, {
          withRestartOrphanedThread: (threadId: ThreadId, effect: Effect.Effect<unknown>) =>
            threadId === "live" ? Effect.succeed(Option.none()) : Effect.map(effect, Option.some),
        } as never),
        Effect.provideService(OrchestrationEngineService, {
          getReadModel: () => Effect.sync(() => ({ threads: [...threads] })),
          dispatch,
        } as never),
        Effect.provideService(ProjectionSnapshotQuery, {
          getThreadDetailById: (threadId: ThreadId) =>
            Effect.sync(() => Option.fromNullishOr(threads.find((t) => t.id === threadId))),
          listTaskLifecycleActivitiesByThreads: () => Effect.succeed([]),
          // Upstream's single-read restart context; none falls back to the detail read.
          getThreadRestartContextById: () => Effect.succeed(Option.none()),
        } as never),
        Effect.provideService(ProjectionPendingInteractionRepository, {
          listUnsettled: () => Effect.succeed([]),
        } as never),
        Effect.provideService(ProviderSessionRuntimeRepository, {
          list: () => Effect.succeed([]),
        } as never),
        Effect.scoped,
      ),
    );

    // Two resumes, two passes; only the first finds work.
    expect(cutoffs).toHaveLength(2);
    expect(dispatched).toEqual([{ type: "thread.session.set", threadId: "orphan" }]);
    expect(threads.find((t) => t.id === "orphan")?.session?.status).toBe("interrupted");
    expect(threads.find((t) => t.id === "live")?.session?.status).toBe("running");
    expect(threads.find((t) => t.id === "fresh")?.session?.status).toBe("running");
    expect(parent.channel.unref).toHaveBeenCalledOnce();
    expect(parent.removeListener).toHaveBeenCalledOnce();
  });
});
