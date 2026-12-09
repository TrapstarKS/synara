// Purpose: Decides the next step of one remote update request from the canonical updater state.
// Layer: Pure desktop policy; desktopUpdateControl.ts runs the steps through main.ts's updater.
import type { DesktopUpdateState } from "@synara/contracts";

import { isUpdateVersionNewer } from "./updateState";

export const REMOTE_UPDATE_MAX_CHECKS = 2;
export const REMOTE_UPDATE_MAX_DOWNLOADS = 3;

export interface RemoteUpdateProgress {
  readonly checks: number;
  readonly downloads: number;
  // checkedAt observed after a check this request ran itself; null until one completed.
  readonly ownCheckedAt: string | null;
}

export interface RemoteUpdateRequest {
  readonly goal: "prepare" | "install";
  readonly expectedVersion?: string | undefined;
  // The version the last install asked for that the app did not come back on (UPD-11).
  readonly notAppliedVersion?: string | null | undefined;
  // Required for prepare; install never runs checks or downloads.
  readonly progress?: RemoteUpdateProgress;
}

export type RemoteUpdateStopReason =
  | "up_to_date"
  | "check_failed"
  | "download_failed"
  | "busy"
  | "not_applied"
  | "below_downloaded"
  | "version_changed";

export type RemoteUpdateStep =
  | { readonly type: "check" }
  | { readonly type: "download" }
  | { readonly type: "ready"; readonly version: string }
  | { readonly type: "install"; readonly version: string }
  | { readonly type: "stop"; readonly reason: RemoteUpdateStopReason };

const stop = (reason: RemoteUpdateStopReason): RemoteUpdateStep => ({ type: "stop", reason });

// Without a newer replacement in the feed, the version that failed to apply is never retried.
function isNotApplied(version: string, notApplied: string | null | undefined): boolean {
  return !!notApplied && !isUpdateVersionNewer(notApplied, version);
}

export function planRemoteUpdateStep(
  state: DesktopUpdateState,
  request: RemoteUpdateRequest,
): RemoteUpdateStep {
  const { notAppliedVersion } = request;

  if (request.goal === "install") {
    // Install acts only on the verified staged payload, never on a fresh feed observation.
    const downloaded = state.status === "downloaded" ? state.downloadedVersion : null;
    if (downloaded === null || !request.expectedVersion) return stop("version_changed");
    if (isUpdateVersionNewer(request.expectedVersion, downloaded)) return stop("below_downloaded");
    if (downloaded !== request.expectedVersion) return stop("version_changed");
    if (isNotApplied(downloaded, notAppliedVersion)) return stop("not_applied");
    return { type: "install", version: downloaded };
  }

  const progress = request.progress ?? { checks: 0, downloads: 0, ownCheckedAt: null };
  // A background check's result is only trusted after this request's own check settled.
  const ownCheck =
    progress.ownCheckedAt !== null &&
    state.checkedAt === progress.ownCheckedAt &&
    state.status !== "checking";
  const retryCheck = (reason: RemoteUpdateStopReason) =>
    progress.checks < REMOTE_UPDATE_MAX_CHECKS ? { type: "check" as const } : stop(reason);
  if (!ownCheck) return retryCheck(state.status === "checking" ? "busy" : "check_failed");

  switch (state.status) {
    case "up-to-date":
      return stop("up_to_date");
    case "available": {
      const version = state.availableVersion;
      if (version === null) return retryCheck("check_failed");
      if (isNotApplied(version, notAppliedVersion)) return stop("not_applied");
      return progress.downloads < REMOTE_UPDATE_MAX_DOWNLOADS
        ? { type: "download" }
        : stop("download_failed");
    }
    case "downloaded": {
      const version = state.downloadedVersion;
      if (version === null) return retryCheck("check_failed");
      if (isNotApplied(version, notAppliedVersion)) return stop("not_applied");
      return { type: "ready", version };
    }
    case "downloading":
      return stop("busy");
    case "error":
      return state.errorContext === "check" ? retryCheck("check_failed") : stop("download_failed");
    default:
      return retryCheck("check_failed");
  }
}
