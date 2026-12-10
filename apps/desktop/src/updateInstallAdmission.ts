// FILE: updateInstallAdmission.ts
// Purpose: Pure policy for the install handoff: why a downloaded update is not handed to the
// installer, and the quitAndInstall arguments each platform needs.
// Layer: Pure desktop policy; main.ts applies it around electron-updater.

export interface UpdateInstallAdmissionInput {
  readonly isQuitting: boolean;
  readonly runtimeRecoveryActive: boolean;
  readonly interfaceUpdateBusy: boolean;
  readonly updaterConfigured: boolean;
  readonly checkInFlight: boolean;
  readonly downloadInFlight: boolean;
  readonly status: string;
}

/**
 * Returns a user-facing reason when the downloaded update cannot be installed right now, or null
 * when the handoff may proceed. Order matters: the first blocker is the one reported.
 */
export function describeUpdateInstallRefusal(input: UpdateInstallAdmissionInput): string | null {
  if (input.isQuitting) return "Synara is already closing, so the update was not installed.";
  if (input.runtimeRecoveryActive) {
    return "Synara is still recovering from an earlier update attempt. Try again in a moment.";
  }
  if (input.interfaceUpdateBusy) {
    return "An interface update is still being prepared. Try again in a moment.";
  }
  if (!input.updaterConfigured) return "The desktop updater is not ready yet.";
  if (input.checkInFlight) {
    return "Synara is still checking for updates. Try installing again in a moment.";
  }
  if (input.downloadInFlight) {
    return "Synara is still downloading an update. Try installing again when it finishes.";
  }
  if (input.status !== "downloaded") return "There is no downloaded update to install.";
  return null;
}

export interface QuitAndInstallArgs {
  readonly isSilent: boolean;
  readonly isForceRunAfter: boolean;
}

/**
 * Windows installs run unattended: the NSIS wizard may sit behind other windows or on a computer
 * nobody is at (remote and fleet updates), and nothing relaunches the app without `--force-run`.
 * macOS (Squirrel) ignores both flags.
 */
export function resolveQuitAndInstallArgs(platform: NodeJS.Platform): QuitAndInstallArgs {
  return platform === "win32"
    ? { isSilent: true, isForceRunAfter: true }
    : { isSilent: false, isForceRunAfter: false };
}
