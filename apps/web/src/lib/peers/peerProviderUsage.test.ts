import { EnvironmentId, WS_METHODS, type ServerGetComposerCatalogResult } from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  peerProviderUsageQueryOptions,
  peerUsageInstances,
  peerUsageSnapshot,
} from "./peerProviderUsage";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const account = (overrides: Record<string, unknown>) => ({
  instanceId: "claudeAgent",
  driver: "claudeAgent",
  enabled: true,
  status: "ready",
  available: true,
  authStatus: "authenticated",
  checkedAt: "2026-12-10T00:00:00.000Z",
  ...overrides,
});

describe("peerUsageInstances", () => {
  it("lists the peer's enabled accounts of the provider, named by the peer", () => {
    const catalog = {
      orchestraMode: true,
      providers: [
        account({}),
        account({ instanceId: "claude_work", displayName: "Work" }),
        account({ instanceId: "claude_off", enabled: false }),
        account({ instanceId: "codex", driver: "codex" }),
      ],
    } as unknown as ServerGetComposerCatalogResult;
    expect(peerUsageInstances(catalog, "claudeAgent")).toEqual([
      {
        instanceId: "claudeAgent",
        driver: "claudeAgent",
        displayName: "Claude",
        isDefault: true,
        hasCustomName: false,
      },
      {
        instanceId: "claude_work",
        driver: "claudeAgent",
        displayName: "Work",
        isDefault: false,
        hasCustomName: true,
      },
    ]);
  });

  it("is empty before the catalog is read", () => {
    expect(peerUsageInstances(undefined, "claudeAgent")).toEqual([]);
  });
});

describe("peerProviderUsage query", () => {
  it("reads the owner's summary for the provider through the peer request, not this computer's", async () => {
    const request = vi.fn(async () => ({
      accounts: [
        {
          provider: "claudeAgent",
          instanceId: "claude_work",
          updatedAt: "2026-12-10T12:00:00.000Z",
          limits: [{ window: "5h", usedPercent: 30, resetsAt: "2026-12-10T15:00:00.000Z" }],
          usageLines: [{ label: "Extra usage", value: "$1 / $50" }],
          status: "ok",
          planName: "Max",
        },
      ],
    }));
    const options = peerProviderUsageQueryOptions(PEER, "claudeAgent", () => request as never);
    expect(options.queryKey).toEqual(["peer-provider-usage", PEER, "claudeAgent"]);
    const snapshots = await (options.queryFn as () => Promise<unknown>)();
    expect(request).toHaveBeenCalledExactlyOnceWith(WS_METHODS.serverReadProviderUsageSummary, {
      provider: "claudeAgent",
    });
    expect(snapshots).toEqual([
      {
        provider: "claudeAgent",
        instanceId: "claude_work",
        updatedAt: "2026-12-10T12:00:00.000Z",
        limits: [{ window: "5h", usedPercent: 30, resetsAt: "2026-12-10T15:00:00.000Z" }],
        usageLines: [{ label: "Extra usage", value: "$1 / $50" }],
        source: "peer",
        status: "ok",
        planName: "Max",
      },
    ]);
  });

  it("does not read without a peer", () => {
    expect(peerProviderUsageQueryOptions(null, "codex", () => vi.fn() as never).enabled).toBe(
      false,
    );
  });
});

describe("peerUsageSnapshot", () => {
  it("never carries reset credits, so no banked-reset control can render", () => {
    const snapshot = peerUsageSnapshot({
      provider: "codex",
      instanceId: "codex",
      updatedAt: "2026-12-10T12:00:00.000Z",
      limits: [],
      usageLines: [],
    } as never);
    expect(snapshot).not.toHaveProperty("resetCredits");
  });
});
