// Purpose: Admits owner shells and approved remote devices to desktop updater RPCs.
// Layer: Server transport; resource leases and provider credentials cannot grant this authority.
import { randomUUID } from "node:crypto";

import {
  WsRpcError,
  type DesktopUpdateIpcRequest,
  type MaintenanceInventory,
  type OrchestrationLatestTurn,
  type OrchestrationPendingInteraction,
  type OrchestrationSession,
  type OrchestrationThread,
  type PendingClaudeCacheReview,
  type ProviderSession,
  type ServerDesktopUpdateInput,
  type ServerDesktopUpdateStatus,
  type ServerProviderStatus,
  type ThreadId,
} from "@synara/contracts";
import { desktopFlavorFromBundleId } from "@synara/shared/betaFeatures";
import { Duration, Effect, Fiber, ServiceMap } from "effect";

import packageJson from "../package.json" with { type: "json" };

import { desktopUpdateBridgeAvailable, requestDesktopUpdate } from "./desktopUpdateBridge";
import { isUnsettledPendingInteraction } from "./orchestration/stalePendingInteractions";
import { InsufficientMigrationBackupSpaceError } from "./persistence/MigrationBackup";
import { buildProviderMaintenanceCandidates } from "./provider/providerMaintenanceInventory";
import type { ProviderServiceShape } from "./provider/Services/ProviderService";

type DesktopUpdateThreadWork = Pick<
  OrchestrationThread,
  "deletedAt" | "hasPendingApprovals" | "hasPendingUserInput"
> & {
  readonly session: Pick<OrchestrationSession, "status" | "activeTurnId"> | null;
  readonly latestTurn: Pick<OrchestrationLatestTurn, "state"> | null;
  readonly pendingInteractions?:
    | readonly Pick<OrchestrationPendingInteraction, "status">[]
    | undefined;
  readonly claudeCacheReview?: Pick<PendingClaudeCacheReview, "status"> | null | undefined;
};

// ProviderService projects idle ready providers as running too; only turn/start evidence blocks.
// Live provider sessions are checked separately; this preserves projected intent and pending work.
export function hasDesktopUpdateThreadWork(thread: DesktopUpdateThreadWork): boolean {
  return (
    !thread.deletedAt &&
    (thread.session?.status === "starting" ||
      thread.session?.activeTurnId != null ||
      thread.latestTurn?.state === "running" ||
      thread.hasPendingApprovals === true ||
      thread.hasPendingUserInput === true ||
      thread.pendingInteractions?.some(isUnsettledPendingInteraction) === true ||
      (thread.claudeCacheReview != null && thread.claudeCacheReview.status !== "failed"))
  );
}

// Provider background tasks may outlive the foreground turn and an adapter's session-list entry.
export function hasDesktopUpdateProviderWork(
  sessions: ReadonlyArray<Pick<ProviderSession, "threadId" | "status" | "activeTurnId">>,
  knownThreadIds: ReadonlyArray<ThreadId>,
  hasLiveRuntimeTasks: ProviderServiceShape["hasLiveRuntimeTasks"],
  listRetainedSessions?: ProviderServiceShape["listRetainedSessions"],
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    // Failed stops are not routable live sessions, but still own unproven process cleanup.
    if (listRetainedSessions && (yield* listRetainedSessions()).length > 0) return true;
    if (
      sessions.some(
        (session) =>
          session.status === "running" ||
          session.status === "connecting" ||
          session.activeTurnId != null,
      )
    )
      return true;
    const threadIds = [
      ...new Set([...knownThreadIds, ...sessions.map((session) => session.threadId)]),
    ];
    if (threadIds.length === 0) return false;
    if (!hasLiveRuntimeTasks) return true;
    const tasks = yield* Effect.forEach(
      threadIds,
      (threadId) => hasLiveRuntimeTasks({ threadId }),
      { concurrency: 4 },
    );
    return tasks.some(Boolean);
  }).pipe(Effect.catchCause(() => Effect.succeed(true)));
}

export interface DesktopUpdateActiveWork {
  readonly busy: boolean;
  // Absent when the read failed; busy is then true without a trustworthy count.
  readonly activeThreadCount?: number;
  // Chats to record for resume when an install interrupts running work.
  readonly activeThreadIds?: ReadonlyArray<ThreadId>;
}

// Counts chats with projected work or a queued turn; non-thread work only affects busy.
export function readDesktopUpdateActiveWork(input: {
  readonly threads: ReadonlyArray<DesktopUpdateThreadWork & Pick<OrchestrationThread, "id">>;
  readonly queuedThreadIds: ReadonlyArray<string>;
  readonly hasOtherWork: boolean;
  readonly providerWork: Effect.Effect<boolean>;
}): Effect.Effect<DesktopUpdateActiveWork> {
  return Effect.gen(function* () {
    const active = new Set<ThreadId>(input.queuedThreadIds as ReadonlyArray<ThreadId>);
    for (const thread of input.threads) {
      if (hasDesktopUpdateThreadWork(thread)) active.add(thread.id);
    }
    const activeThreadCount = active.size;
    const busy = activeThreadCount > 0 || input.hasOtherWork || (yield* input.providerWork);
    return { busy, activeThreadCount, activeThreadIds: [...active] };
  });
}

const approvedRemoteSessions = new Map<string, string>();
export const CurrentDesktopUpdateAuthority = ServiceMap.Reference<string | undefined>(
  "synara/ws/DesktopUpdateAuthority",
  { defaultValue: () => undefined },
);

// Only the verified Remote gateway's RPC bridge calls this; attachment/resource binding does not.
export function authorizeRemoteDesktopUpdateSession(sessionId: string): () => void {
  const authority = `remote:${randomUUID()}`;
  approvedRemoteSessions.set(sessionId, authority);
  return () => {
    if (approvedRemoteSessions.get(sessionId) === authority)
      approvedRemoteSessions.delete(sessionId);
  };
}

const MAINTENANCE_AUTHORITY_PREFIX = "maintenance:";

/**
 * `peer` sessions get `maintenance:<peerId>` only when admission has just
 * confirmed the companion's live grant for that peer (UPD-04); otherwise none.
 */
export function desktopUpdateAuthorityForSession(
  sessionId: string,
  role: "owner" | "client" | "peer",
  grantedPeerId?: string,
): string | undefined {
  if (role === "peer")
    return grantedPeerId ? `${MAINTENANCE_AUTHORITY_PREFIX}${grantedPeerId}` : undefined;
  return role === "owner" ? `owner:${sessionId}` : approvedRemoteSessions.get(sessionId);
}

/**
 * The desktop window's own loopback connection carries no session ticket, yet it is the owner:
 * it gets the owner authority so this app can read its own maintenance inventory (UPD-28).
 * A local `peer` connection gets its authority only from admission's live grant check.
 */
export function localConnectionDesktopUpdateAuthority(
  role: "owner" | "client" | "peer",
): string | undefined {
  return role === "owner"
    ? desktopUpdateAuthorityForSession(`local:${randomUUID()}`, "owner")
    : undefined;
}

export function isMaintenanceAuthority(authority: string | undefined): boolean {
  return authority?.startsWith(MAINTENANCE_AUTHORITY_PREFIX) === true;
}

// Busy reads fail closed, including a provider/session read that cannot establish idleness.
export const MAINTENANCE_NO_DESKTOP_APP_REASON =
  "No Synara desktop app is attached to this server (headless or dev).";

export const MAINTENANCE_UPDATER_DISABLED_REASON =
  "The desktop updater is disabled in this Synara app. Update it manually.";

function serverFlavor(): MaintenanceInventory["flavor"] {
  const flavor = desktopFlavorFromBundleId(process.env.SYNARA_DESKTOP_BUNDLE_ID);
  // Development and unknown builds report production, as the desktop updater does.
  return flavor === "development" || flavor === "unknown" ? "production" : flavor;
}

// Same bound as the web quit wait (QUIT_RESUME_PREPARE_TIMEOUT_MS), which the server cannot import.
export const DESKTOP_UPDATE_RESUME_PREPARE_TIMEOUT_MS = 1500;
export const DESKTOP_UPDATE_RESUME_PROMPT =
  "Synara restarted to install an update while this chat was still running. Continue where you left off.";

// Records the chats for resume (and interrupts them); resolves with the recorded ids.
export type DesktopUpdateResumePreparer = (input: {
  readonly threadIds: ReadonlyArray<ThreadId>;
  readonly continuationPrompt: string;
}) => Effect.Effect<{ readonly recordedThreadIds: ReadonlyArray<ThreadId> }, unknown>;

function serverPlatform(): MaintenanceInventory["platform"] {
  return process.platform === "darwin" || process.platform === "win32" ? process.platform : "linux";
}

// Detached so a timeout leaves a late write to the abandon sweep instead of interrupting it mid-write.
function prepareResumeBounded(
  prepareResume: DesktopUpdateResumePreparer,
  threadIds: ReadonlyArray<ThreadId>,
) {
  return Effect.gen(function* () {
    if (threadIds.length === 0) return { recordedThreadIds: [] };
    const fiber = yield* Effect.forkDetach(
      prepareResume({ threadIds, continuationPrompt: DESKTOP_UPDATE_RESUME_PROMPT }),
    );
    return yield* Fiber.join(fiber).pipe(
      Effect.timeout(Duration.millis(DESKTOP_UPDATE_RESUME_PREPARE_TIMEOUT_MS)),
    );
  }).pipe(Effect.catchCause(() => Effect.succeed(undefined)));
}

// Snapshot of this server's own database before the install IPC (D-115).
export type DesktopUpdatePreUpdateBackup = {
  // Space check only; runs before anything is interrupted.
  readonly preflight: Effect.Effect<void, unknown>;
  readonly create: (targetVersion: string) => Effect.Effect<unknown, unknown>;
};

// The backup runs before anything is interrupted (UPD-16 B1), so a failure never stopped a chat.
function preUpdateBackupError(cause: unknown): WsRpcError {
  const outcome = "Nothing was stopped.";
  return cause instanceof InsufficientMigrationBackupSpaceError
    ? new WsRpcError({
        code: "insufficient_backup_space",
        message: `Not enough free disk space to back up Synara's data before updating. ${outcome}`,
      })
    : new WsRpcError({
        code: "pre_update_backup_failed",
        message: `Synara could not back up its data before updating. ${outcome}`,
      });
}

export function makeDesktopUpdateRpcHandlers<E, R, PR = never>(
  readActiveWork: Effect.Effect<DesktopUpdateActiveWork, E, R>,
  readProviderStatuses: Effect.Effect<
    ReadonlyArray<ServerProviderStatus>,
    never,
    PR
  > = Effect.succeed([]),
  prepareResume?: DesktopUpdateResumePreparer,
  preUpdateBackup?: DesktopUpdatePreUpdateBackup,
  // HUB-84 setting; read failures fall back to its default (true).
  readContinueThreadsAfterRestart: Effect.Effect<boolean, unknown, never> = Effect.succeed(true),
) {
  const activeWork = readActiveWork.pipe(
    Effect.catch(() => Effect.succeed<DesktopUpdateActiveWork>({ busy: true })),
  );
  const busy = activeWork.pipe(Effect.map((work) => work.busy));
  const authority = Effect.gen(function* () {
    const value = yield* CurrentDesktopUpdateAuthority;
    if (
      !value ||
      (!value.startsWith("owner:") &&
        !isMaintenanceAuthority(value) &&
        !Array.from(approvedRemoteSessions.values()).includes(value))
    ) {
      return yield* Effect.fail(
        new WsRpcError({
          message: "Desktop updates require an authenticated owner or approved remote device.",
        }),
      );
    }
    return value;
  });
  const request = (input: Omit<DesktopUpdateIpcRequest, "type" | "id">) =>
    Effect.tryPromise({
      try: () => requestDesktopUpdate(input),
      catch: () =>
        new WsRpcError({
          message: "Desktop updater is unavailable. Reconnect and refresh its status.",
        }),
    });
  const status = Effect.gen(function* () {
    const caller = yield* authority;
    const work = yield* activeWork;
    const isBusy = work.busy;
    const count =
      work.activeThreadCount === undefined ? {} : { activeThreadCount: work.activeThreadCount };
    if (!desktopUpdateBridgeAvailable())
      return {
        supported: false,
        state: null,
        busy: isBusy,
        ...count,
        message:
          "Updates from iOS require the packaged Synara Desktop app on macOS with its updater enabled.",
      } satisfies ServerDesktopUpdateStatus;
    const result = yield* request({ action: "status", authority: caller });
    return {
      ...result.status,
      busy: isBusy || result.status.busy,
      ...count,
      message:
        result.status.message ??
        (isBusy ? "Finish running chats and tasks before restarting Synara." : null),
    };
  });
  const action = (input: ServerDesktopUpdateInput) =>
    Effect.gen(function* () {
      const caller = yield* authority;
      if (input.action === "install" && (input.confirmRestart !== true || !input.expectedVersion)) {
        return yield* Effect.fail(
          new WsRpcError({
            message:
              "Confirm the downloaded update version and the connection interruption before restarting.",
          }),
        );
      }
      const current = yield* status;
      // Remote callers declare their flavor; Stable and Beta never update each other.
      if (input.callerFlavor && input.callerFlavor !== (current.state?.flavor ?? serverFlavor())) {
        return yield* Effect.fail(
          new WsRpcError({
            code: "flavor_mismatch",
            message: "This computer runs a different Synara channel and was skipped.",
          }),
        );
      }
      const interrupt = input.action === "install" && input.interruptRunning === true;
      if (!current.supported || (input.action === "install" && current.busy && !interrupt))
        return { accepted: false, status: current };
      const backup = input.action === "install" ? preUpdateBackup : undefined;
      if (backup) {
        yield* backup.preflight.pipe(Effect.mapError((cause) => preUpdateBackupError(cause)));
        // UPD-16 B1: snapshot before the resume record. A long backup must not outlive
        // QUIT_RESUME_ABANDON_AFTER_MS between the record and the install IPC.
        if (input.expectedVersion) {
          yield* backup
            .create(input.expectedVersion)
            .pipe(Effect.mapError((cause) => preUpdateBackupError(cause)));
        }
      }
      let resume: { interrupted: boolean; resumable: number } | undefined;
      if (interrupt) {
        // Fresh read: the record must cover work that started during the status round trip.
        const work = yield* activeWork;
        resume = { interrupted: work.busy, resumable: 0 };
        if (work.busy) {
          const threadIds = work.activeThreadIds ?? [];
          // A failed read has no ids to record; never interrupt chats that cannot resume.
          const prepared =
            prepareResume && (threadIds.length > 0 || work.activeThreadCount === 0)
              ? yield* prepareResumeBounded(prepareResume, threadIds)
              : undefined;
          if (!prepared) {
            return yield* Effect.fail(
              new WsRpcError({
                code: "resume_prepare_failed",
                message: "Synara could not save running chats for resume, so it did not restart.",
              }),
            );
          }
          resume.resumable = prepared.recordedThreadIds.length;
        }
      } else if (input.action === "install" && (yield* busy)) {
        // The parent status round trip may overlap a turn start; re-read immediately before commit.
        return {
          accepted: false,
          status: {
            ...current,
            busy: true,
            message: "Finish running chats and tasks before restarting Synara.",
          },
        };
      }
      const result = yield* request({
        action: input.action,
        authority: caller,
        ...(input.expectedVersion ? { expectedVersion: input.expectedVersion } : {}),
        ...(input.restartToken ? { restartToken: input.restartToken } : {}),
      });
      if (result.refusal) {
        return yield* Effect.fail(
          new WsRpcError({
            code: result.refusal,
            message: result.status.message ?? "The desktop updater refused this update.",
          }),
        );
      }
      return {
        ...result,
        ...resume,
        status: { ...result.status, busy: current.busy || result.status.busy },
      };
    });
  // Same authority and busy read as status; a failed count read reports one active thread.
  const inventory = Effect.gen(function* () {
    const current = yield* status;
    const providers = buildProviderMaintenanceCandidates(yield* readProviderStatuses);
    const state = current.state;
    const continueAfterRestart = yield* readContinueThreadsAfterRestart.pipe(
      Effect.catch(() => Effect.succeed(true)),
    );
    const capability: Pick<MaintenanceInventory, "updateCapability" | "unsupportedReason"> =
      !desktopUpdateBridgeAvailable()
        ? { updateCapability: "none", unsupportedReason: MAINTENANCE_NO_DESKTOP_APP_REASON }
        : current.supported && state?.enabled
          ? { updateCapability: "desktop-ipc" }
          : {
              updateCapability: "manual",
              unsupportedReason: state?.message ?? MAINTENANCE_UPDATER_DISABLED_REASON,
            };
    return {
      flavor: state?.flavor ?? serverFlavor(),
      appVersion: state?.currentVersion ?? packageJson.version,
      platform: serverPlatform(),
      ...capability,
      desktopUpdate: state,
      activeThreadCount: current.activeThreadCount ?? 1,
      ...(current.notAppliedVersion ? { notAppliedVersion: current.notAppliedVersion } : {}),
      // Quit-resume runs in the desktop shell's quit coordinator, so it needs the bridge.
      continuesThreads: desktopUpdateBridgeAvailable() && continueAfterRestart,
      providers,
      updating: state?.status === "downloading",
    } satisfies MaintenanceInventory;
  });
  return { status, action, inventory };
}
