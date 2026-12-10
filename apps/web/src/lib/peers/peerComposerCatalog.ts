// FILE: peerComposerCatalog.ts
// Purpose: What the composer's model, effort and worker pickers need from a paired computer:
//          its provider accounts (`server.getComposerCatalog`) and each enabled account's
//          models (`provider.listModels`), shaped like this computer's own catalog so the same
//          pickers render them. The draft for that computer lives under its own draft id, so
//          its choices never mix with this computer's draft.
// Layer: Peer composer data
// Depends on: the peer relay request handle and the local model option helpers.

import {
  type EnvironmentId,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderKind,
  type ProviderListModelsResult,
  type ProviderModelDescriptor,
  type ServerGetComposerCatalogResult,
  type ServerProviderStatus,
  ThreadId,
  WS_METHODS,
} from "@synara/contracts";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { getAppModelOptions } from "../../appSettings";
import type {
  ProviderModelOptionsByProviderInstance,
  ProviderModelPickerInstance,
} from "../../components/chat/ProviderModelPicker";
import { mergeDynamicModelOptions, type ProviderModelOption } from "../../providerModelOptions";
import type { PeerRequest } from "./peerThreadCreate";

/** The composer draft that holds a paired computer's model, effort and worker choices. */
export function peerComposerDraftThreadId(
  draftThreadId: ThreadId,
  environmentId: EnvironmentId,
): ThreadId {
  return ThreadId.makeUnsafe(`peer-draft:${environmentId}:${draftThreadId}`);
}

export interface PeerComposerCatalog {
  readonly loaded: boolean;
  readonly failed: boolean;
  readonly orchestraMode: boolean;
  readonly providers: ReadonlyArray<ServerProviderStatus>;
  readonly providerInstances: ReadonlyArray<ProviderModelPickerInstance>;
  readonly modelOptionsByProvider: Record<ProviderKind, ReadonlyArray<ProviderModelOption>>;
  readonly modelOptionsByProviderInstance: ProviderModelOptionsByProviderInstance;
  readonly runtimeModelsByProvider: Record<ProviderKind, ReadonlyArray<ProviderModelDescriptor>>;
  readonly runtimeModelsByProviderInstance: Partial<
    Record<ProviderInstanceId, ReadonlyArray<ProviderModelDescriptor>>
  >;
  readonly loadingModelProviders: Partial<Record<ProviderKind, boolean>>;
  readonly discoveryErrorsByProvider: Partial<Record<ProviderKind, string | undefined>>;
}

const ALL_PROVIDER_KINDS = [
  "codex",
  "claudeAgent",
  "cursor",
  "antigravity",
  "grok",
  "droid",
  "opencode",
  "pi",
  "devin",
  "chatgpt",
  "omp",
] as const satisfies readonly ProviderKind[];

function emptyByProvider<T>(value: () => T): Record<ProviderKind, T> {
  return Object.fromEntries(ALL_PROVIDER_KINDS.map((kind) => [kind, value()])) as Record<
    ProviderKind,
    T
  >;
}

/** The peer's accounts as provider statuses and picker tabs, in the peer's own order. */
export function peerProviderStatuses(
  catalog: ServerGetComposerCatalogResult,
): ServerProviderStatus[] {
  return catalog.providers.map(
    (provider) =>
      ({
        provider: provider.driver,
        driver: provider.driver,
        instanceId: provider.instanceId,
        ...(provider.displayName ? { displayName: provider.displayName } : {}),
        enabled: provider.enabled,
        status: provider.status,
        available: provider.available,
        authStatus: provider.authStatus,
        ...(provider.autoAvailable !== undefined ? { autoAvailable: provider.autoAvailable } : {}),
        checkedAt: provider.checkedAt,
      }) as ServerProviderStatus,
  );
}

export function peerProviderInstances(
  catalog: ServerGetComposerCatalogResult,
): ProviderModelPickerInstance[] {
  return catalog.providers.map((provider) => ({
    instanceId: provider.instanceId,
    provider: provider.driver as ProviderKind,
    label: provider.displayName ?? provider.instanceId,
    ...(provider.accentColor ? { accentColor: provider.accentColor } : {}),
    enabled: provider.enabled,
    isDefault: provider.instanceId === provider.driver,
  }));
}

/**
 * Shapes the peer's discovered models like the local catalog: the built-in options merged with
 * what each account reported. The provider-level lists use each provider's default account.
 */
export function buildPeerModelCatalog(input: {
  readonly instances: ReadonlyArray<ProviderModelPickerInstance>;
  readonly modelsByInstance: Partial<
    Record<ProviderInstanceId, ProviderListModelsResult | undefined>
  >;
}): Pick<
  PeerComposerCatalog,
  | "modelOptionsByProvider"
  | "modelOptionsByProviderInstance"
  | "runtimeModelsByProvider"
  | "runtimeModelsByProviderInstance"
> {
  const modelOptionsByProvider = emptyByProvider<ReadonlyArray<ProviderModelOption>>(() => []);
  const runtimeModelsByProvider = emptyByProvider<ReadonlyArray<ProviderModelDescriptor>>(() => []);
  const modelOptionsByProviderInstance: ProviderModelOptionsByProviderInstance = {};
  const runtimeModelsByProviderInstance: Partial<
    Record<ProviderInstanceId, ReadonlyArray<ProviderModelDescriptor>>
  > = {};
  for (const instance of input.instances) {
    const discovered = input.modelsByInstance[instance.instanceId]?.models ?? [];
    const staticOptions = getAppModelOptions(instance.provider, [], null);
    const options =
      discovered.length > 0
        ? mergeDynamicModelOptions({
            provider: instance.provider,
            staticOptions,
            dynamicModels: discovered,
          })
        : staticOptions;
    modelOptionsByProviderInstance[instance.instanceId] = options;
    runtimeModelsByProviderInstance[instance.instanceId] = discovered;
    const isProviderDefault =
      instance.isDefault || modelOptionsByProvider[instance.provider].length === 0;
    if (isProviderDefault) {
      modelOptionsByProvider[instance.provider] = options;
      runtimeModelsByProvider[instance.provider] = discovered;
    }
  }
  return {
    modelOptionsByProvider,
    modelOptionsByProviderInstance,
    runtimeModelsByProvider,
    runtimeModelsByProviderInstance,
  };
}

/**
 * The selection a peer thread starts with: the draft's choice when that account exists and is
 * enabled on the peer, else the project's default, else the composer's own, else the peer's
 * first enabled account with its first model. Null until the peer's accounts are known.
 */
export function resolvePeerComposerModelSelection(input: {
  readonly draftSelection: ModelSelection | null | undefined;
  readonly projectDefault: ModelSelection | null | undefined;
  readonly fallback: ModelSelection | null | undefined;
  readonly instances: ReadonlyArray<ProviderModelPickerInstance>;
  readonly modelOptionsByProviderInstance: ProviderModelOptionsByProviderInstance;
}): ModelSelection | null {
  const usable = (selection: ModelSelection | null | undefined): selection is ModelSelection => {
    if (!selection) return false;
    const instanceId = selection.instanceId ?? selection.provider;
    return input.instances.some(
      (instance) =>
        instance.instanceId === instanceId &&
        instance.provider === selection.provider &&
        instance.enabled,
    );
  };
  for (const candidate of [input.draftSelection, input.projectDefault, input.fallback]) {
    if (usable(candidate)) return candidate;
  }
  const first = input.instances.find((instance) => instance.enabled);
  const model = first ? input.modelOptionsByProviderInstance[first.instanceId]?.[0]?.slug : null;
  if (!first || !model) return null;
  return {
    provider: first.provider,
    instanceId: first.instanceId,
    model,
  } as ModelSelection;
}

const EMPTY_CATALOG: ServerGetComposerCatalogResult = { providers: [], orchestraMode: false };

/** Reads the peer's accounts once online, then each enabled account's models. */
export function usePeerComposerCatalog(
  environmentId: EnvironmentId | null,
  online: boolean,
  readRequest: (environmentId: EnvironmentId) => PeerRequest,
): PeerComposerCatalog {
  const catalogQuery = useQuery({
    queryKey: ["peer-composer-catalog", environmentId],
    enabled: Boolean(environmentId && online),
    retry: 1,
    staleTime: 60_000,
    queryFn: () =>
      readRequest(environmentId!)<ServerGetComposerCatalogResult>(
        WS_METHODS.serverGetComposerCatalog,
        {},
      ),
  });
  const catalog = catalogQuery.data ?? EMPTY_CATALOG;
  const providers = useMemo(() => peerProviderStatuses(catalog), [catalog]);
  const providerInstances = useMemo(() => peerProviderInstances(catalog), [catalog]);
  const enabledInstances = useMemo(
    () => providerInstances.filter((instance) => instance.enabled),
    [providerInstances],
  );
  const modelQueries = useQueries({
    queries: enabledInstances.map((instance) => ({
      queryKey: ["peer-composer-models", environmentId, instance.provider, instance.instanceId],
      enabled: Boolean(environmentId && online),
      retry: 1,
      staleTime: 60_000,
      queryFn: () =>
        readRequest(environmentId!)<ProviderListModelsResult>(WS_METHODS.providerListModels, {
          provider: instance.provider,
          instanceId: instance.instanceId,
          refresh: "if-stale",
        }),
    })),
  });
  const modelResults = modelQueries.map((query) => query.data);
  const modelResultsKey = modelQueries.map((query) => query.dataUpdatedAt).join(",");
  const models = useMemo(() => {
    const modelsByInstance: Partial<Record<ProviderInstanceId, ProviderListModelsResult>> = {};
    enabledInstances.forEach((instance, index) => {
      const result = modelResults[index];
      if (result) modelsByInstance[instance.instanceId] = result;
    });
    return buildPeerModelCatalog({ instances: providerInstances, modelsByInstance });
    // modelResultsKey stands in for the query results array, which is new on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabledInstances, providerInstances, modelResultsKey]);
  const loadingModelProviders: Partial<Record<ProviderKind, boolean>> = {};
  const discoveryErrorsByProvider: Partial<Record<ProviderKind, string | undefined>> = {};
  enabledInstances.forEach((instance, index) => {
    const query = modelQueries[index];
    if (query?.isLoading) loadingModelProviders[instance.provider] = true;
    const error = query?.data?.error ?? (query?.isError ? "Could not load models" : undefined);
    if (error && discoveryErrorsByProvider[instance.provider] === undefined) {
      discoveryErrorsByProvider[instance.provider] = error;
    }
  });
  return {
    loaded: catalogQuery.isSuccess,
    failed: catalogQuery.isError,
    orchestraMode: catalog.orchestraMode,
    providers,
    providerInstances,
    ...models,
    loadingModelProviders,
    discoveryErrorsByProvider,
  };
}
