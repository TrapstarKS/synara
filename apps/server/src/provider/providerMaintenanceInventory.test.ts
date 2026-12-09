import { describe, expect, it } from "vitest";
import type { ServerProviderStatus } from "@synara/contracts";

import {
  buildProviderMaintenanceCandidates,
  PROVIDER_MANUAL_REASON_DIVERGENT,
  PROVIDER_MANUAL_REASON_NO_COMMAND,
  PROVIDER_MANUAL_REASON_UNSUPPORTED,
} from "./providerMaintenanceInventory.ts";

type Advisory = NonNullable<ServerProviderStatus["versionAdvisory"]>;

function status(
  driver: string,
  instanceId: string,
  advisory: Partial<Advisory> | null,
  enabled = true,
): ServerProviderStatus {
  return {
    provider: driver,
    driver,
    instanceId,
    enabled,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: "2026-12-08T00:00:00.000Z",
    ...(advisory
      ? {
          versionAdvisory: {
            status: "behind_latest",
            currentVersion: "1.0.0",
            latestVersion: "1.1.0",
            updateCommand: `npm install -g ${driver}@latest`,
            canUpdate: true,
            checkedAt: null,
            message: null,
            ...advisory,
          },
        }
      : {}),
  } as unknown as ServerProviderStatus;
}

describe("buildProviderMaintenanceCandidates", () => {
  it("offers one click for every package-managed provider and keeps omp manual", () => {
    const drivers = ["codex", "claudeAgent", "antigravity", "droid", "opencode", "pi", "omp"];
    const candidates = buildProviderMaintenanceCandidates(
      drivers.map((driver) => status(driver, driver, {})),
    );
    expect(candidates.map((c) => [c.provider, c.oneClick, c.manualReason])).toEqual([
      ...drivers.slice(0, -1).map((driver) => [driver, true, undefined]),
      ["omp", false, PROVIDER_MANUAL_REASON_UNSUPPORTED],
    ]);
  });

  it("dedupes instances by driver with the lowest current and highest latest version", () => {
    const [candidate, ...rest] = buildProviderMaintenanceCandidates([
      status("codex", "codex", { currentVersion: "1.2.0", latestVersion: "1.3.0" }),
      status("codex", "codex-work", { currentVersion: "1.0.0", latestVersion: "1.4.0" }),
    ]);
    expect(rest).toEqual([]);
    expect(candidate).toEqual({
      provider: "codex",
      instanceId: "codex",
      currentVersion: "1.0.0",
      latestVersion: "1.4.0",
      oneClick: true,
    });
  });

  it("is not one click when instances disagree on the update command", () => {
    const [candidate] = buildProviderMaintenanceCandidates([
      status("codex", "codex", { updateCommand: "npm install -g @openai/codex@latest" }),
      status("codex", "codex-brew", { updateCommand: "brew upgrade --cask codex" }),
    ]);
    expect(candidate).toMatchObject({
      oneClick: false,
      manualReason: PROVIDER_MANUAL_REASON_DIVERGENT,
    });
  });

  it("is not one click when any instance cannot update", () => {
    const [candidate] = buildProviderMaintenanceCandidates([
      status("pi", "pi", {}),
      status("pi", "pi-2", { canUpdate: false, updateCommand: null }),
    ]);
    expect(candidate).toMatchObject({
      oneClick: false,
      manualReason: PROVIDER_MANUAL_REASON_NO_COMMAND,
    });
  });

  it("skips disabled, current, unknown-latest and advisory-less instances", () => {
    expect(
      buildProviderMaintenanceCandidates([
        status("codex", "codex", {}, false),
        status("droid", "droid", { status: "current" }),
        status("pi", "pi", { status: "behind_latest", latestVersion: null }),
        status("opencode", "opencode", null),
        status("cursor", "cursor", { status: "unknown" }),
      ]),
    ).toEqual([]);
  });

  it("keeps drivers outside the update map manual", () => {
    const [candidate] = buildProviderMaintenanceCandidates([status("cursor", "cursor", {})]);
    expect(candidate).toMatchObject({
      oneClick: false,
      manualReason: PROVIDER_MANUAL_REASON_UNSUPPORTED,
    });
  });
});
