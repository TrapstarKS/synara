import {
  ThreadId,
  EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ServerGetComposerCatalogResult,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  buildPeerModelCatalog,
  peerComposerDraftThreadId,
  peerProviderInstances,
  peerProviderStatuses,
  resolvePeerComposerModelSelection,
} from "./peerComposerCatalog";

const catalog: ServerGetComposerCatalogResult = {
  orchestraMode: true,
  providers: [
    {
      instanceId: "codex" as ProviderInstanceId,
      driver: "codex",
      enabled: true,
      status: "ready",
      available: true,
      authStatus: "authenticated",
      checkedAt: "2026-12-10T00:00:00.000Z",
    },
    {
      instanceId: "claudeAgent" as ProviderInstanceId,
      driver: "claudeAgent",
      enabled: true,
      status: "ready",
      available: true,
      authStatus: "authenticated",
      checkedAt: "2026-12-10T00:00:00.000Z",
    },
    {
      instanceId: "claude_alt" as ProviderInstanceId,
      driver: "claudeAgent",
      displayName: "alt",
      accentColor: "#ff8800",
      enabled: true,
      status: "ready",
      available: true,
      authStatus: "authenticated",
      checkedAt: "2026-12-10T00:00:00.000Z",
    },
    {
      instanceId: "cursor" as ProviderInstanceId,
      driver: "cursor",
      enabled: false,
      status: "warning",
      available: false,
      authStatus: "unknown",
      checkedAt: "2026-12-10T00:00:00.000Z",
    },
  ],
};

describe("peer composer catalog", () => {
  it("shows every account of that computer, not only the project's provider", () => {
    const instances = peerProviderInstances(catalog);
    expect(instances.map((instance) => [instance.instanceId, instance.label])).toEqual([
      ["codex", "codex"],
      ["claudeAgent", "claudeAgent"],
      ["claude_alt", "alt"],
      ["cursor", "cursor"],
    ]);
    expect(instances.find((instance) => instance.instanceId === "claude_alt")).toMatchObject({
      provider: "claudeAgent",
      isDefault: false,
      accentColor: "#ff8800",
    });
    expect(peerProviderStatuses(catalog).map((status) => status.provider)).toEqual([
      "codex",
      "claudeAgent",
      "claudeAgent",
      "cursor",
    ]);
  });

  it("merges each account's discovered models and keeps effort descriptors", () => {
    const instances = peerProviderInstances(catalog);
    const models = buildPeerModelCatalog({
      instances,
      modelsByInstance: {
        ["claude_alt" as ProviderInstanceId]: {
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Opus 5.5",
              supportedReasoningEfforts: [{ value: "low" }, { value: "xhigh" }],
            },
          ],
        },
      },
    });
    expect(
      models.modelOptionsByProviderInstance["claude_alt" as ProviderInstanceId]?.some(
        (option) => option.slug === "claude-opus-5-5",
      ),
    ).toBe(true);
    expect(
      models.runtimeModelsByProviderInstance["claude_alt" as ProviderInstanceId]?.[0]
        ?.supportedReasoningEfforts,
    ).toEqual([{ value: "low" }, { value: "xhigh" }]);
    // The provider-level list follows the default account.
    expect(models.runtimeModelsByProvider.claudeAgent).toEqual([]);
  });

  it("starts from the draft's choice, else the project default, else the first account", () => {
    const instances = peerProviderInstances(catalog);
    const { modelOptionsByProviderInstance } = buildPeerModelCatalog({
      instances,
      modelsByInstance: {},
    });
    const alt = {
      provider: "claudeAgent",
      instanceId: "claude_alt",
      model: "claude-opus-5-5",
      options: { effort: "xhigh" },
    } as unknown as ModelSelection;
    const disabled = { provider: "cursor", instanceId: "cursor", model: "x" } as ModelSelection;
    const missing = { provider: "codex", instanceId: "codex_other", model: "y" } as ModelSelection;
    expect(
      resolvePeerComposerModelSelection({
        draftSelection: alt,
        projectDefault: null,
        fallback: null,
        instances,
        modelOptionsByProviderInstance,
      }),
    ).toBe(alt);
    expect(
      resolvePeerComposerModelSelection({
        draftSelection: disabled,
        projectDefault: missing,
        fallback: alt,
        instances,
        modelOptionsByProviderInstance,
      }),
    ).toBe(alt);
    const first = resolvePeerComposerModelSelection({
      draftSelection: null,
      projectDefault: null,
      fallback: null,
      instances,
      modelOptionsByProviderInstance,
    });
    expect(first).toMatchObject({ provider: "codex", instanceId: "codex" });
  });

  it("keeps each computer's draft apart from this computer's", () => {
    const draft = ThreadId.makeUnsafe("draft-1");
    const a = peerComposerDraftThreadId(draft, EnvironmentId.makeUnsafe("env-a"));
    const b = peerComposerDraftThreadId(draft, EnvironmentId.makeUnsafe("env-b"));
    expect(a).not.toBe(draft);
    expect(a).not.toBe(b);
  });
});
