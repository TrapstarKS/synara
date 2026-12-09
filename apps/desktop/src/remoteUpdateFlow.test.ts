// Purpose: One case per rule of the remote update step plan; no updater is driven.
import type { DesktopUpdateState } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { planRemoteUpdateStep, type RemoteUpdateRequest } from "./remoteUpdateFlow";
import { createInitialDesktopUpdateState } from "./updateMachine";

const CHECKED = "2026-12-09T00:00:00.000Z";
const state = (patch: Partial<DesktopUpdateState>): DesktopUpdateState => ({
  ...createInitialDesktopUpdateState(
    "1.0.0-remote.1",
    { hostArch: "arm64", appArch: "arm64", runningUnderArm64Translation: false },
    "remote",
  ),
  enabled: true,
  status: "idle",
  ...patch,
});
const own = { checks: 1, downloads: 0, ownCheckedAt: CHECKED };
const prepare = (patch: Partial<RemoteUpdateRequest> = {}): RemoteUpdateRequest => ({
  goal: "prepare",
  progress: own,
  ...patch,
});

describe("planRemoteUpdateStep", () => {
  it.each<[string, Partial<DesktopUpdateState>, RemoteUpdateRequest, unknown]>([
    // A background state is only trusted after this request's own check.
    [
      "checks first even when a background check already found an update",
      { status: "available", availableVersion: "1.0.1-remote.1", checkedAt: CHECKED },
      prepare({ progress: { checks: 0, downloads: 0, ownCheckedAt: null } }),
      { type: "check" },
    ],
    [
      "rechecks when a background check replaced the own result",
      { status: "available", availableVersion: "1.0.1-remote.1", checkedAt: "later" },
      prepare(),
      { type: "check" },
    ],
    // At most 2 checks.
    [
      "retries a failed check once",
      { status: "error", errorContext: "check", checkedAt: CHECKED },
      prepare(),
      { type: "check" },
    ],
    [
      "stops after the second failed check",
      { status: "error", errorContext: "check", checkedAt: CHECKED },
      prepare({ progress: { ...own, checks: 2 } }),
      { type: "stop", reason: "check_failed" },
    ],
    [
      "stops after two checks that never settled on their own result",
      { status: "checking", checkedAt: "background" },
      prepare({ progress: { checks: 2, downloads: 0, ownCheckedAt: null } }),
      { type: "stop", reason: "busy" },
    ],
    [
      "stops when the feed has nothing newer",
      { status: "up-to-date", checkedAt: CHECKED },
      prepare(),
      { type: "stop", reason: "up_to_date" },
    ],
    // At most 3 downloads.
    [
      "downloads an available update",
      { status: "available", availableVersion: "1.0.1-remote.1", checkedAt: CHECKED },
      prepare({ progress: { ...own, downloads: 2 } }),
      { type: "download" },
    ],
    [
      "stops after the third download",
      { status: "available", availableVersion: "1.0.1-remote.1", checkedAt: CHECKED },
      prepare({ progress: { ...own, downloads: 3 } }),
      { type: "stop", reason: "download_failed" },
    ],
    [
      "is ready once the payload is staged",
      { status: "downloaded", downloadedVersion: "1.0.1-remote.1", checkedAt: CHECKED },
      prepare(),
      { type: "ready", version: "1.0.1-remote.1" },
    ],
    // notAppliedVersion is never reinstalled without a newer replacement.
    [
      "refuses to download the version that did not apply",
      { status: "available", availableVersion: "1.0.1-remote.1", checkedAt: CHECKED },
      prepare({ notAppliedVersion: "1.0.1-remote.1" }),
      { type: "stop", reason: "not_applied" },
    ],
    [
      "downloads a newer replacement for the version that did not apply",
      { status: "available", availableVersion: "1.0.1-remote.2", checkedAt: CHECKED },
      prepare({ notAppliedVersion: "1.0.1-remote.1" }),
      { type: "download" },
    ],
    [
      "refuses to install the staged version that did not apply",
      { status: "downloaded", downloadedVersion: "1.0.1-remote.1" },
      { goal: "install", expectedVersion: "1.0.1-remote.1", notAppliedVersion: "1.0.1-remote.1" },
      { type: "stop", reason: "not_applied" },
    ],
    // Never installs below the downloaded version.
    [
      "refuses an install below the downloaded version",
      { status: "downloaded", downloadedVersion: "1.0.2-remote.1" },
      { goal: "install", expectedVersion: "1.0.1-remote.1" },
      { type: "stop", reason: "below_downloaded" },
    ],
    [
      "refuses an install when nothing is staged",
      { status: "available", availableVersion: "1.0.1-remote.1" },
      { goal: "install", expectedVersion: "1.0.1-remote.1" },
      { type: "stop", reason: "version_changed" },
    ],
    [
      "installs the exact staged version",
      { status: "downloaded", downloadedVersion: "1.0.1-remote.1" },
      { goal: "install", expectedVersion: "1.0.1-remote.1" },
      { type: "install", version: "1.0.1-remote.1" },
    ],
  ])("%s", (_name, patch, request, expected) => {
    expect(planRemoteUpdateStep(state(patch), request)).toEqual(expected);
  });
});
