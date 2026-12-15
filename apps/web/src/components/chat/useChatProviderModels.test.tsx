import { EnvironmentId, WS_METHODS, type ServerGetComposerCatalogResult } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSettingsSchema, newChatDefaultForProvider } from "../../appSettings";
import { createEmptyThreadDraft } from "../../composerDraftDomain";
import * as environmentApi from "../../lib/peers/environmentApi";
import { makeProject, makeThread } from "../../storeTestFixtures";
import { useChatProviderModels } from "./useChatProviderModels";

const peer = EnvironmentId.makeUnsafe("peer-mac");
const checkedAt = "2026-12-10T00:00:00.000Z";
const catalog: ServerGetComposerCatalogResult = {
  orchestraMode: false,
  providers: ["codex", "codex_mac"].map((instanceId) => ({
    driver: "codex",
    instanceId,
    enabled: true,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt,
  })),
};

function renderModels(client: QueryClient, picked?: string) {
  const thread = makeThread({
    session: {
      provider: "codex",
      status: "ready",
      orchestrationStatus: "ready",
      createdAt: checkedAt,
      updatedAt: checkedAt,
    },
  });
  const settings = AppSettingsSchema.makeUnsafe({
    customCodexModels: ["windows-only"],
    providerInstances: { codex_windows: { driver: "codex", enabled: true } },
  });
  const results: ReturnType<typeof useChatProviderModels>[] = [];
  function Probe() {
    results.push(
      useChatProviderModels({
        threadId: thread.id,
        activeThread: thread,
        activeProject: makeProject({
          defaultModelSelection: {
            provider: "codex",
            instanceId: "codex_mac",
            model: "gpt-5-codex",
          },
        }),
        composerDraft: {
          ...createEmptyThreadDraft(),
          activeProvider: picked ?? null,
          modelSelectionByProvider: picked
            ? {
                [picked]: { provider: "codex", instanceId: picked, model: "gpt-5-codex" },
              }
            : {},
        },
        settings,
        newChatDefault: newChatDefaultForProvider("codex"),
        resolvedThreadWorktreePath: null,
        allowProviderHandoff: true,
        peerEnvironmentId: peer,
        peerOnline: true,
      }),
    );
    return null;
  }
  renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <Probe />
    </QueryClientProvider>,
  );
  return results[0]!;
}

describe("paired thread model selection", () => {
  afterEach(() => vi.restoreAllMocks());

  it("only enables suggestions when the paired host advertises them", () => {
    const client = new QueryClient();
    try {
      const key = ["peer-composer-catalog", peer];
      client.setQueryData(key, catalog);
      expect(renderModels(client).peerCatalog?.supportsComposerPredictions).toBe(false);
      client.setQueryData(key, { ...catalog, supportsComposerPredictions: true });
      expect(renderModels(client).peerCatalog?.supportsComposerPredictions).toBe(true);
    } finally {
      client.clear();
    }
  });

  it("uses the host accounts and refreshes only the selected host account over the relay", async () => {
    const client = new QueryClient();
    client.setQueryData(["peer-composer-catalog", peer], catalog);
    const request = vi.fn().mockResolvedValue({ models: [{ slug: "mac-only", name: "Mac only" }] });
    const readApi = vi
      .spyOn(environmentApi, "getSharedPeerEnvironmentApi")
      .mockReturnValue({ request } as unknown as environmentApi.PeerEnvironmentApi);
    const models = renderModels(client, "codex_mac");
    expect(models.providerInstances.map((instance) => instance.instanceId)).toEqual([
      "codex",
      "codex_mac",
    ]);
    expect(models.boundProviderInstanceId).toBe("codex");
    expect(models.selectedModelSelection.instanceId).toBe("codex_mac");
    expect(models.customModelsByProvider.codex).toEqual([]);
    expect(models.providerOptionsForDispatch).toBeUndefined();
    await models.refreshModels("codex", "codex_windows", "now");
    expect(readApi).not.toHaveBeenCalled();
    await models.refreshModels("codex", "codex_mac", "now");
    expect(readApi).toHaveBeenCalledWith(peer);
    expect(request).toHaveBeenCalledExactlyOnceWith(WS_METHODS.providerListModels, {
      provider: "codex",
      instanceId: "codex_mac",
      refresh: "now",
    });
    const refreshed = renderModels(client, "codex_mac");
    expect(refreshed.runtimeModelsByProviderInstance.codex_mac).toMatchObject([
      { slug: "mac-only" },
    ]);
    expect(refreshed.runtimeModelsByProviderInstance.codex).toEqual([]);
    client.clear();
  });

  it("retains an unavailable pick for send validation instead of substituting another account", () => {
    const client = new QueryClient();
    client.setQueryData(["peer-composer-catalog", peer], catalog);
    expect(renderModels(client, "codex_removed").selectedModelSelection.instanceId).toBe(
      "codex_removed",
    );
    client.clear();
  });

  it("keeps a host thread with no instance on the default account even when the project specifies another one", () => {
    const client = new QueryClient();
    client.setQueryData(["peer-composer-catalog", peer], catalog);
    const models = renderModels(client);
    expect(models.selectedProviderInstanceId).toBe("codex");
    expect(models.selectedModelSelection.instanceId).toBe("codex");
    client.clear();
  });
});
