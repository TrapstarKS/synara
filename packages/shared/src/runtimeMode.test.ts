import type { ProviderKind, RuntimeMode } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  normalizeRuntimeModeForProvider,
  orchestraWorkerRuntimeIssue,
  orchestraWorkerRuntimeMode,
  providerSupportsAutoRuntimeMode,
  runtimeModeEscalatesPrivilege,
} from "./runtimeMode";

describe("runtime mode compatibility", () => {
  it("limits Auto to providers with a native reviewer", () => {
    expect(providerSupportsAutoRuntimeMode("codex")).toBe(true);
    expect(providerSupportsAutoRuntimeMode("claudeAgent")).toBe(true);
    expect(providerSupportsAutoRuntimeMode("opencode")).toBe(false);
    expect(providerSupportsAutoRuntimeMode("cursor")).toBe(false);
  });

  it("normalizes only unsupported Auto selections", () => {
    expect(normalizeRuntimeModeForProvider("auto", "opencode")).toBe("approval-required");
    expect(normalizeRuntimeModeForProvider("approval-required", "opencode")).toBe(
      "approval-required",
    );
    expect(normalizeRuntimeModeForProvider("full-access", "opencode")).toBe("full-access");
  });

  it("treats Auto as more privileged than Supervised but less privileged than Full access", () => {
    expect(runtimeModeEscalatesPrivilege("approval-required", "auto")).toBe(true);
    expect(runtimeModeEscalatesPrivilege("auto", "full-access")).toBe(true);
    expect(runtimeModeEscalatesPrivilege("auto", "approval-required")).toBe(false);
  });

  const modes: RuntimeMode[] = ["approval-required", "auto", "full-access"];
  const providers: ProviderKind[] = ["codex", "claudeAgent", "opencode", "cursor", "antigravity"];

  it("orchestra worker never runs wider than the parent", () => {
    for (const parent of modes) {
      expect(orchestraWorkerRuntimeMode(parent)).toBe(parent);
      expect(runtimeModeEscalatesPrivilege(parent, orchestraWorkerRuntimeMode(parent))).toBe(false);
      for (const workerProvider of providers) {
        const issue = orchestraWorkerRuntimeIssue({ parentRuntimeMode: parent, workerProvider });
        if (issue !== null) {
          expect(issue).toContain(`"${parent}"`);
          for (const wider of modes.filter((m) => runtimeModeEscalatesPrivilege(parent, m))) {
            expect(issue).not.toContain(`"${wider}"`);
          }
        }
      }
    }
    expect(
      orchestraWorkerRuntimeIssue({
        parentRuntimeMode: "approval-required",
        workerProvider: "codex",
      }),
    ).toBeNull();
  });

  it("antigravity worker requires a full-access parent", () => {
    expect(
      orchestraWorkerRuntimeIssue({
        parentRuntimeMode: "full-access",
        workerProvider: "antigravity",
      }),
    ).toBeNull();
    for (const parent of ["approval-required", "auto"] as const) {
      expect(
        orchestraWorkerRuntimeIssue({ parentRuntimeMode: parent, workerProvider: "antigravity" }),
      ).toMatch(/Full access orchestrator/);
    }
  });

  it("auto parent with a provider without auto is refused", () => {
    expect(
      orchestraWorkerRuntimeIssue({ parentRuntimeMode: "auto", workerProvider: "opencode" }),
    ).toBe(`Provider "opencode" cannot run a worker in the orchestrator's "auto" mode.`);
    expect(
      orchestraWorkerRuntimeIssue({ parentRuntimeMode: "auto", workerProvider: "claudeAgent" }),
    ).toBeNull();
  });
});
