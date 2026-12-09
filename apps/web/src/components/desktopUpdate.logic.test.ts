import { describe, expect, it } from "vitest";
import type { DesktopUpdateActionResult, DesktopUpdateState } from "@synara/contracts";

import {
  getArm64IntelBuildWarningDescription,
  getDesktopUpdateActionError,
  getDesktopUpdateAlreadyCurrentNotice,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDownloadPercent,
  getDesktopUpdateErrorSignature,
  getDesktopUpdateWaitingForAgents,
  getDesktopInterfaceUpdateMessage,
  isDesktopInterfaceUpdateBusy,
  isDesktopUpdateButtonDisabled,
  isDesktopUpdateInstallInFlight,
  resolveDesktopUpdateButtonAction,
  resolveInstallAction,
  shouldRecommendManualDesktopDownload,
  shouldShowArm64IntelBuildWarning,
  shouldShowDesktopUpdateButton,
  shouldShowDesktopInterfaceUpdate,
  shouldToastDesktopUpdateActionResult,
  shouldOpenUpdateFleetDialog,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
  installFailureCount: 0,
  flavor: "production",
  releaseUrl: null,
};

describe("compatible interface update presentation", () => {
  const interfaceUpdate = {
    status: "applied" as const,
    currentVersion: "1.1.0",
    targetVersion: "1.1.0",
    attemptId: "attempt",
    message: null,
  };
  it("separates UI and native versions while keeping the native install available", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      downloadedVersion: "1.1.0",
      interfaceUpdate,
    };
    expect(getDesktopInterfaceUpdateMessage(state, "1.1.0")).toContain("Interface 1.1.0");
    expect(getDesktopInterfaceUpdateMessage(state, "1.1.0")).toContain("Native app 1.0.0");
    expect(resolveDesktopUpdateButtonAction(state)).toBe("install");
    expect(state.currentVersion).toBe("1.0.0");
  });
  it("hides the option for old native builds and unsupported platforms", () => {
    expect(shouldShowDesktopInterfaceUpdate(baseState, true)).toBe(false);
    expect(shouldShowDesktopInterfaceUpdate({ ...baseState, interfaceUpdate }, false)).toBe(false);
    expect(
      shouldShowDesktopInterfaceUpdate(
        { ...baseState, interfaceUpdate: { ...interfaceUpdate, status: "unsupported" } },
        true,
      ),
    ).toBe(false);
    expect(shouldShowDesktopInterfaceUpdate({ ...baseState, interfaceUpdate }, true)).toBe(true);
  });
  it("explains the required restart and distinguishes preparing from completed", () => {
    expect(
      getDesktopInterfaceUpdateMessage(
        { ...baseState, interfaceUpdate: { ...interfaceUpdate, status: "restart-required" } },
        "1.0.0",
      ),
    ).toContain("Restart and install");
    expect(
      isDesktopInterfaceUpdateBusy({
        ...baseState,
        interfaceUpdate: { ...interfaceUpdate, status: "preparing" },
      }),
    ).toBe(true);
    expect(isDesktopInterfaceUpdateBusy({ ...baseState, interfaceUpdate })).toBe(false);
  });
});

describe("desktop update button state", () => {
  it("keeps a manual check button available when idle", () => {
    expect(shouldShowDesktopUpdateButton(baseState)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(baseState)).toBe("check");
    expect(getDesktopUpdateButtonTooltip(baseState)).toBe("Check for updates");
  });

  it("shows a download action when an update is available", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.1.0",
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(isDesktopUpdateButtonDisabled(state)).toBe(true);
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(isDesktopUpdateButtonDisabled(state)).toBe(false);
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("keeps install action available after an install error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      downloadedVersion: "1.1.0",
      availableVersion: "1.1.0",
      message: "shutdown timeout",
      errorContext: "install",
      canRetry: true,
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("install");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("shows a failed native handoff's required relaunch without offering another install", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      downloadedVersion: "1.1.0",
      availableVersion: "1.1.0",
      errorContext: "install",
      canRetry: false,
      message: "Fully quit and reopen Synara before retrying the update.",
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(isDesktopUpdateButtonDisabled(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("none");
    expect(getDesktopUpdateButtonTooltip(state)).toBe(state.message);
  });

  it("rebuilds updater state after a failed install restart", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      downloadedVersion: null,
      message: "Synara restarted before the update was installed.",
      errorContext: "install",
      canRetry: true,
      installFailureCount: 1,
    };

    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(isDesktopUpdateButtonDisabled(state)).toBe(false);
    expect(getDesktopUpdateButtonTooltip(state)).toBe(
      "Synara restarted, but update 1.1.0 was not installed. Click to try again.",
    );
  });

  it("keeps update errors with known versions actionable even when context is missing", () => {
    expect(
      resolveDesktopUpdateButtonAction({
        ...baseState,
        status: "error",
        availableVersion: "1.1.0",
        downloadedVersion: "1.1.0",
        message: "native updater failed",
        errorContext: null,
        canRetry: true,
      }),
    ).toBe("install");

    expect(
      resolveDesktopUpdateButtonAction({
        ...baseState,
        status: "error",
        availableVersion: "1.1.0",
        message: "native updater failed",
        errorContext: null,
        canRetry: true,
      }),
    ).toBe("download");
  });

  it("keeps the retry button available after check errors", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      message: "network unavailable",
      errorContext: "check",
      canRetry: true,
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("check");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to check again");
  });

  it("hides non-actionable update errors without a known version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      message: "native updater failed",
      errorContext: "install",
      canRetry: false,
    };

    expect(resolveDesktopUpdateButtonAction(state)).toBe("none");
    expect(shouldShowDesktopUpdateButton(state)).toBe(false);
  });

  it("disables the button while downloading", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "downloading",
      availableVersion: "1.1.0",
      downloadPercent: 42.5,
    };
    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(isDesktopUpdateButtonDisabled(state)).toBe(true);
    expect(getDesktopUpdateButtonTooltip(state)).toContain("42%");
    expect(getDesktopUpdateDownloadPercent(state)).toBe(42);
  });

  it("surfaces a clamped integer download percentage only while downloading", () => {
    expect(getDesktopUpdateDownloadPercent(null)).toBeNull();
    expect(
      getDesktopUpdateDownloadPercent({
        ...baseState,
        status: "downloading",
        downloadPercent: null,
      }),
    ).toBeNull();
    expect(
      getDesktopUpdateDownloadPercent({
        ...baseState,
        status: "downloading",
        downloadPercent: 37.9,
      }),
    ).toBe(37);
    expect(
      getDesktopUpdateDownloadPercent({
        ...baseState,
        status: "downloading",
        downloadPercent: 126.9,
      }),
    ).toBe(100);
    expect(
      getDesktopUpdateDownloadPercent({ ...baseState, status: "downloading", downloadPercent: -8 }),
    ).toBe(0);
    // Percentage stays hidden outside the active download (e.g. ready to install).
    expect(
      getDesktopUpdateDownloadPercent({ ...baseState, status: "downloaded", downloadPercent: 100 }),
    ).toBeNull();
  });

  it("keeps the update check visible and disabled while it is in flight", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "checking",
    };

    expect(shouldShowDesktopUpdateButton(state)).toBe(true);
    expect(resolveDesktopUpdateButtonAction(state)).toBe("check");
    expect(isDesktopUpdateButtonDisabled(state)).toBe(true);
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Checking for updates");
  });

  it("shows retry tooltips while keeping retryable updater states actionable", () => {
    const downloadFailure: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.1.0",
      message: "checksum mismatch",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(downloadFailure)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(downloadFailure)).toContain("Click to retry");

    const installFailure: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      downloadedVersion: "1.1.0",
      availableVersion: "1.1.0",
      message: "shutdown timeout",
      errorContext: "install",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(installFailure)).toBe("install");
    expect(getDesktopUpdateButtonTooltip(installFailure)).toContain("Click to retry");
  });
});

describe("getDesktopUpdateActionError", () => {
  it("returns user-visible message for accepted failed attempts", () => {
    const result: DesktopUpdateActionResult = {
      accepted: true,
      completed: false,
      state: {
        ...baseState,
        status: "available",
        availableVersion: "1.1.0",
        message: "checksum mismatch",
        errorContext: "download",
        canRetry: true,
      },
    };
    expect(getDesktopUpdateActionError(result)).toBe("checksum mismatch");
  });

  it("ignores messages for non-accepted attempts", () => {
    const result: DesktopUpdateActionResult = {
      accepted: false,
      completed: false,
      state: {
        ...baseState,
        status: "error",
        message: "background failure",
        errorContext: "check",
        canRetry: false,
      },
    };
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });
});

describe("getDesktopUpdateAlreadyCurrentNotice", () => {
  it("returns an info notice when a download/install resolves to up-to-date", () => {
    const result: DesktopUpdateActionResult = {
      accepted: false,
      completed: false,
      state: {
        ...baseState,
        status: "up-to-date",
        currentVersion: "1.0.0",
      },
    };
    expect(getDesktopUpdateAlreadyCurrentNotice(result)).toBe(
      "You're already on the latest version (1.0.0).",
    );
  });

  it("returns null when the version was genuinely actionable", () => {
    const result: DesktopUpdateActionResult = {
      accepted: true,
      completed: false,
      state: {
        ...baseState,
        status: "available",
        availableVersion: "1.1.0",
        message: "checksum mismatch",
        errorContext: "download",
      },
    };
    expect(getDesktopUpdateAlreadyCurrentNotice(result)).toBeNull();
  });
});

describe("isDesktopUpdateInstallInFlight", () => {
  it("keeps an accepted install latched while the updater still reports downloaded", () => {
    const result: DesktopUpdateActionResult = {
      accepted: true,
      completed: false,
      state: {
        ...baseState,
        status: "downloaded",
        downloadedVersion: "1.1.0",
        availableVersion: "1.1.0",
      },
    };
    expect(isDesktopUpdateInstallInFlight(result)).toBe(true);
  });

  it("clears for rejected, completed, or already-failed installs", () => {
    expect(
      isDesktopUpdateInstallInFlight({
        accepted: false,
        completed: false,
        state: {
          ...baseState,
          status: "downloaded",
          downloadedVersion: "1.1.0",
        },
      }),
    ).toBe(false);
    expect(
      isDesktopUpdateInstallInFlight({
        accepted: true,
        completed: true,
        state: {
          ...baseState,
          status: "downloaded",
          downloadedVersion: "1.1.0",
        },
      }),
    ).toBe(false);
    // Both an immediate handoff failure and the watchdog preserve the artifact
    // as downloaded so Retry can install it without downloading again.
    const failedState: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      downloadedVersion: "1.1.0",
      errorContext: "install",
      message: "Backend did not stop in time",
      canRetry: true,
    };
    expect(
      isDesktopUpdateInstallInFlight({
        accepted: true,
        completed: false,
        state: failedState,
      }),
    ).toBe(false);
  });
});

describe("desktop update UI helpers", () => {
  it("toasts only for accepted incomplete actions", () => {
    expect(
      shouldToastDesktopUpdateActionResult({
        accepted: true,
        completed: false,
        state: baseState,
      }),
    ).toBe(true);
    expect(
      shouldToastDesktopUpdateActionResult({
        accepted: true,
        completed: true,
        state: baseState,
      }),
    ).toBe(false);
  });

  it("recommends a manual download after repeated install failures", () => {
    expect(
      shouldRecommendManualDesktopDownload({
        ...baseState,
        installFailureCount: 2,
        releaseUrl: "https://example.com/releases",
      }),
    ).toBe(true);
    expect(
      shouldRecommendManualDesktopDownload({
        ...baseState,
        installFailureCount: 1,
        releaseUrl: "https://example.com/releases",
      }),
    ).toBe(false);
    expect(
      shouldRecommendManualDesktopDownload({
        ...baseState,
        installFailureCount: 3,
        releaseUrl: null,
      }),
    ).toBe(false);
  });

  it("includes the install failure count in error signatures", () => {
    const failedState = {
      ...baseState,
      status: "error" as const,
      availableVersion: "1.1.0",
      errorContext: "install" as const,
      message: "Install failed",
    };

    expect(getDesktopUpdateErrorSignature({ ...failedState, installFailureCount: 1 })).not.toBe(
      getDesktopUpdateErrorSignature({ ...failedState, installFailureCount: 2 }),
    );
  });

  it("shows an Apple Silicon warning for Intel builds under Rosetta", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      hostArch: "arm64",
      appArch: "x64",
      runningUnderArm64Translation: true,
    };

    expect(shouldShowArm64IntelBuildWarning(state)).toBe(true);
    expect(getArm64IntelBuildWarningDescription(state)).toContain("Apple Silicon");
    expect(getArm64IntelBuildWarningDescription(state)).toContain("Intel build");
  });
});

describe("desktop update install-when-idle", () => {
  it("installs when zero agents are active", () => {
    expect(getDesktopUpdateWaitingForAgents({ busy: false, activeThreadCount: 0 })).toBeNull();
    expect(resolveInstallAction({ busy: false, count: 0, installWhenIdle: true })).toBe("install");
  });

  it("waits with the count while N agents are active", () => {
    expect(getDesktopUpdateWaitingForAgents({ busy: true, activeThreadCount: 3 })).toEqual({
      count: 3,
    });
    expect(getDesktopUpdateWaitingForAgents({ busy: true })).toEqual({ count: null });
    expect(resolveInstallAction({ busy: true, count: 3, installWhenIdle: true })).toBe("wait");
    expect(resolveInstallAction({ busy: false, count: 2, installWhenIdle: true })).toBe("wait");
  });

  it("fails closed to waiting when the server status is unavailable", () => {
    expect(getDesktopUpdateWaitingForAgents(null)).toEqual({ count: null });
    expect(resolveInstallAction({ busy: null, count: null, installWhenIdle: true })).toBe("wait");
  });

  it("does nothing without an install-when-idle intent", () => {
    expect(resolveInstallAction({ busy: false, count: 0, installWhenIdle: false })).toBe("none");
    expect(resolveInstallAction({ busy: true, count: 1, installWhenIdle: false })).toBe("none");
  });
});

describe("shouldOpenUpdateFleetDialog", () => {
  it("keeps the local flow without peers and without provider updates", () => {
    expect(
      shouldOpenUpdateFleetDialog({ action: "install", peerCount: 0, providerUpdateCount: 0 }),
    ).toBe(false);
  });

  it("opens the fleet dialog with a peer or a provider update", () => {
    expect(
      shouldOpenUpdateFleetDialog({ action: "install", peerCount: 1, providerUpdateCount: 0 }),
    ).toBe(true);
    expect(
      shouldOpenUpdateFleetDialog({ action: "download", peerCount: 0, providerUpdateCount: 2 }),
    ).toBe(true);
  });

  it("never replaces a plain check or a disabled button", () => {
    for (const action of ["check", "none"] as const) {
      expect(shouldOpenUpdateFleetDialog({ action, peerCount: 3, providerUpdateCount: 3 })).toBe(
        false,
      );
    }
  });
});
