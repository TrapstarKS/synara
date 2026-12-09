// FILE: desktopUpdate.logic.ts
// Purpose: Maps desktop updater state into sidebar button actions and copy.
// Layer: Web UI state helper
// Depends on: Desktop update IPC contracts.

import type {
  DesktopUpdateActionResult,
  DesktopUpdateState,
  ServerDesktopUpdateStatus,
} from "@synara/contracts";

export function shouldShowDesktopInterfaceUpdate(
  state: DesktopUpdateState | null,
  bridgeAvailable: boolean,
): boolean {
  return (
    bridgeAvailable &&
    state?.interfaceUpdate !== undefined &&
    state.interfaceUpdate.status !== "unsupported"
  );
}

export function isDesktopInterfaceUpdateBusy(state: DesktopUpdateState | null): boolean {
  return (
    state?.interfaceUpdate?.status === "preparing" || state?.interfaceUpdate?.status === "reloading"
  );
}

export function getDesktopInterfaceUpdateMessage(
  state: DesktopUpdateState,
  uiVersion: string,
): string {
  const update = state.interfaceUpdate;
  if (update?.message) return update.message;
  if (update?.status === "restart-required") {
    return "This update changes the native app. Restart and install to complete the update.";
  }
  if (update?.status === "preparing")
    return "Preparing a compatible interface update. You can keep working.";
  if (update?.status === "reloading")
    return "Reloading the interface and reconnecting to the running server.";
  if (update?.status === "unsupported")
    return "Interface updates are unavailable in this native app.";
  return `Interface ${uiVersion}. Native app ${state.currentVersion}. Native changes require a restart.`;
}

export type DesktopUpdateButtonAction = "check" | "download" | "install" | "none";

export function resolveDesktopUpdateButtonAction(
  state: DesktopUpdateState,
): DesktopUpdateButtonAction {
  if (state.status === "error" && state.errorContext === "install" && !state.canRetry) {
    return "none";
  }
  if (
    state.status === "idle" ||
    state.status === "checking" ||
    state.status === "up-to-date" ||
    (state.status === "error" && state.errorContext === "check")
  ) {
    return "check";
  }
  if (state.status === "available") {
    return "download";
  }
  if (state.status === "downloaded") {
    return "install";
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && !state.downloadedVersion && state.availableVersion) {
      return "download";
    }
    if (
      state.downloadedVersion &&
      (state.errorContext === "install" || state.errorContext === null)
    ) {
      return "install";
    }
    if (
      state.availableVersion &&
      (state.errorContext === "download" || state.errorContext === null)
    ) {
      return "download";
    }
  }
  return "none";
}

export function shouldShowDesktopUpdateButton(state: DesktopUpdateState | null): boolean {
  if (!state?.enabled) return false;
  return (
    state.status === "checking" ||
    state.status === "downloading" ||
    resolveDesktopUpdateButtonAction(state) !== "none" ||
    (state.status === "error" &&
      state.errorContext === "install" &&
      Boolean(state.downloadedVersion))
  );
}

export function shouldShowArm64IntelBuildWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function isDesktopUpdateButtonDisabled(state: DesktopUpdateState | null): boolean {
  return (
    (state?.status === "error" && state.errorContext === "install" && !state.canRetry) ||
    state?.status === "downloading" ||
    state?.status === "checking" ||
    (state?.status === "available" && state.errorContext !== "download")
  );
}

/**
 * Clamped, integer download percentage to surface on the update button while a
 * download is in flight. Returns null outside the downloading state or when the
 * updater has not reported a finite percentage yet.
 */
export function getDesktopUpdateDownloadPercent(state: DesktopUpdateState | null): number | null {
  if (!state || state.status !== "downloading") return null;
  const percent = state.downloadPercent;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  return Math.max(0, Math.min(100, Math.floor(percent)));
}

export function getArm64IntelBuildWarningDescription(state: DesktopUpdateState): string {
  if (!shouldShowArm64IntelBuildWarning(state)) {
    return "This install is using the correct architecture.";
  }

  const action = resolveDesktopUpdateButtonAction(state);
  if (action === "download") {
    return "This Mac has Apple Silicon, but Synara is still running the Intel build under Rosetta. Synara is preparing the native Apple Silicon update.";
  }
  if (action === "install") {
    return "This Mac has Apple Silicon, but Synara is still running the Intel build under Rosetta. Click Update to restart into the native Apple Silicon build.";
  }
  return "This Mac has Apple Silicon, but Synara is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.";
}

export function getDesktopUpdateButtonTooltip(
  state: DesktopUpdateState,
  options?: { installing?: boolean },
): string {
  if (options?.installing) {
    return "Applying update...";
  }
  if (state.status === "error" && state.errorContext === "install" && !state.canRetry) {
    return state.message ?? "Fully quit and reopen Synara before retrying the update.";
  }
  if (state.status === "idle") {
    return "Check for updates";
  }
  if (state.status === "checking") {
    return "Checking for updates...";
  }
  if (state.status === "up-to-date") {
    return `You're up to date on ${state.currentVersion}. Click to check again.`;
  }
  if (state.errorContext === "install" && !state.downloadedVersion && state.availableVersion) {
    return `Synara restarted, but update ${state.availableVersion} was not installed. Click to try again.`;
  }
  if (state.errorContext === "download" && state.availableVersion) {
    return `Could not prepare update ${state.availableVersion}. Click to retry.`;
  }
  if (state.errorContext === "install" && (state.downloadedVersion || state.availableVersion)) {
    return `Could not install update ${state.downloadedVersion ?? state.availableVersion}. Click to retry.`;
  }
  if (state.status === "available") {
    return `Preparing update ${state.availableVersion ?? ""}`.trim();
  }
  if (state.status === "downloading") {
    const progress =
      typeof state.downloadPercent === "number" ? ` (${Math.floor(state.downloadPercent)}%)` : "";
    return `Preparing update${progress}`;
  }
  if (state.status === "downloaded") {
    return `Update ${state.downloadedVersion ?? state.availableVersion ?? "ready"} is ready. Click to restart and install.`;
  }
  if (state.status === "error") {
    if (state.errorContext === "check") {
      return state.message
        ? `${state.message}. Click to check again.`
        : "Update check failed. Click to try again.";
    }
    if (state.errorContext === "download" && state.availableVersion) {
      return `Could not prepare update ${state.availableVersion}. Click to retry.`;
    }
    if (state.errorContext === "install" && state.downloadedVersion) {
      return `Could not install update ${state.downloadedVersion}. Click to retry.`;
    }
    return state.message ?? "Update failed";
  }
  return "Update available";
}

export function getDesktopUpdateActionError(result: DesktopUpdateActionResult): string | null {
  if (!result.accepted || result.completed) return null;
  if (typeof result.state.message !== "string") return null;
  const message = result.state.message.trim();
  return message.length > 0 ? message : null;
}

export function shouldToastDesktopUpdateActionResult(result: DesktopUpdateActionResult): boolean {
  return result.accepted && !result.completed;
}

// installUpdate resolves as soon as the quit-and-install handoff starts, while
// the updater still reports "downloaded". That state means the install is in
// flight, so callers must not treat the accepted-but-incomplete result as done.
export function isDesktopUpdateInstallInFlight(result: DesktopUpdateActionResult): boolean {
  return (
    result.accepted &&
    !result.completed &&
    result.state.status === "downloaded" &&
    result.state.errorContext !== "install"
  );
}

// A download/install request can resolve to "up-to-date" when the offered version
// turned out not to be newer (stale updater state). That is not an error, so the UI
// should show an informational notice instead of silently resetting the button.
export function getDesktopUpdateAlreadyCurrentNotice(
  result: DesktopUpdateActionResult,
): string | null {
  if (result.completed || result.state.status !== "up-to-date") {
    return null;
  }
  return `You're already on the latest version (${result.state.currentVersion}).`;
}

export function shouldRecommendManualDesktopDownload(state: DesktopUpdateState | null): boolean {
  return Boolean(state && state.installFailureCount >= 2 && state.releaseUrl);
}

// Stable identity for an in-app update failure, used to avoid toasting the same
// download/install error twice (e.g. once from the click handler and again when
// the install watchdog pushes the recovered state). Returns null for states that
// have no actionable manual-download fallback (checks, successes, in-progress).
export function getDesktopUpdateErrorSignature(state: DesktopUpdateState | null): string | null {
  if (!state || (state.errorContext !== "download" && state.errorContext !== "install")) {
    return null;
  }
  const version = state.downloadedVersion ?? state.availableVersion ?? "";
  return `${state.errorContext}:${version}:${state.installFailureCount}:${state.message ?? ""}`;
}

// Server-reported agent work that holds back an update install. `null` status means the server
// could not be read; that fails closed as waiting with an unknown (`null`) count.
export type DesktopUpdateWaitingForAgents = { count: number | null };

export function getDesktopUpdateWaitingForAgents(
  status: Pick<ServerDesktopUpdateStatus, "busy" | "activeThreadCount"> | null,
): DesktopUpdateWaitingForAgents | null {
  if (status === null) return { count: null };
  const count = status.activeThreadCount ?? null;
  if (!status.busy && !count) return null;
  return { count };
}

export type DesktopUpdateInstallAction = "install" | "wait" | "none";

// `busy: null` means the busy read failed or is pending: never install on an unknown answer.
export function resolveInstallAction(input: {
  busy: boolean | null;
  count: number | null;
  installWhenIdle: boolean;
}): DesktopUpdateInstallAction {
  if (!input.installWhenIdle) return "none";
  if (input.busy !== false || (input.count ?? 0) > 0) return "wait";
  return "install";
}

/**
 * UPD-28: the rail button opens the fleet dialog instead of installing directly when there is
 * more than this app to update: a paired computer, or a one-click provider update here. Without
 * either it keeps the FEAT-13 local flow. "check" stays a plain check.
 */
export function shouldOpenUpdateFleetDialog(input: {
  readonly action: DesktopUpdateButtonAction;
  readonly peerCount: number;
  readonly providerUpdateCount: number;
}): boolean {
  if (input.action !== "download" && input.action !== "install") return false;
  return input.peerCount > 0 || input.providerUpdateCount > 0;
}
