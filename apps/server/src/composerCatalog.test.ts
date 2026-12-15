import { ServerGetComposerCatalogResult, type ServerProviderStatus } from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { buildComposerCatalog } from "./composerCatalog";

const status = (overrides: Partial<ServerProviderStatus>): ServerProviderStatus =>
  ({
    provider: "claudeAgent",
    driver: "claudeAgent",
    instanceId: "claudeAgent",
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: "2026-12-10T00:00:00.000Z",
    ...overrides,
  }) as ServerProviderStatus;

describe("buildComposerCatalog", () => {
  it("decodes catalogs from hosts predating account handoff without advertising support", () => {
    const legacy = { providers: [], orchestraMode: true };
    expect(Schema.decodeUnknownSync(ServerGetComposerCatalogResult)(legacy)).toEqual(legacy);
  });

  it("does not infer paired prediction support from account handoff on older hosts", () => {
    const legacy = { providers: [], orchestraMode: true, supportsAccountHandoff: true };
    expect(
      Schema.decodeUnknownSync(ServerGetComposerCatalogResult)(legacy).supportsComposerPredictions,
    ).toBeUndefined();
  });

  it("keeps every account with its picker fields and drops identity, paths and update output", () => {
    const catalog = buildComposerCatalog({
      orchestraMode: true,
      supportsComposerPredictions: true,
      providerInstances: {
        claude_alt: { driver: "claudeAgent", accentColor: "#ff8800" },
      } as never,
      providers: [
        status({
          accountEmail: "owner@example.com",
          accountOrganization: "Org",
          authLabel: "Claude Max",
          autoRuntimeModeBinaryPath: "/usr/local/bin/claude",
          version: "2.0.0",
          autoAvailable: true,
        }),
        status({
          instanceId: "claude_alt" as never,
          displayName: "alt",
          enabled: false,
        }),
        status({ provider: "codex", driver: "codex", instanceId: "codex" as never }),
      ],
    });
    expect(catalog).toEqual({
      orchestraMode: true,
      supportsAccountHandoff: true,
      supportsComposerPredictions: true,
      providers: [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          autoAvailable: true,
          checkedAt: "2026-12-10T00:00:00.000Z",
        },
        {
          instanceId: "claude_alt",
          driver: "claudeAgent",
          displayName: "alt",
          accentColor: "#ff8800",
          enabled: false,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: "2026-12-10T00:00:00.000Z",
        },
        {
          instanceId: "codex",
          driver: "codex",
          enabled: true,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    });
    expect(Schema.decodeUnknownSync(ServerGetComposerCatalogResult)(catalog)).toEqual(catalog);
    expect(JSON.stringify(catalog)).not.toMatch(/owner@example|\/usr\/local|Claude Max|2\.0\.0/);
  });
});
