// FILE: useThreadRecap.ts
// Purpose: Idle-generate compact per-thread recaps without wiring into transcript rendering.
// Layer: React hook
// Exports: useThreadRecap for the Environment panel.

import {
  WS_METHODS,
  type ModelSelection,
  type ProviderStartOptions,
  type ServerGenerateThreadRecapResult,
  type ThreadId,
} from "@synara/contracts";
import { useEffect, useRef, useState } from "react";

import {
  deriveThreadRecapSource,
  persistThreadRecapCache,
  readPersistedThreadRecapCache,
  releaseSupersededThreadRecapStatus,
  resolveThreadRecapIdleMs,
  shouldScheduleThreadRecapGeneration,
  upsertPersistedThreadRecap,
  type PersistedThreadRecap,
} from "~/lib/threadRecap";
import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { readNativeApi } from "~/nativeApi";
import type { Thread } from "~/types";

interface ThreadRecapCacheEntry {
  readonly text: string;
  readonly coveredMessageId: string | null;
  readonly sourceSignature: string;
  readonly status: "idle" | "pending" | "error";
  readonly updatedAt: string | null;
}

export interface UseThreadRecapInput {
  readonly thread: Thread | null | undefined;
  readonly cwd: string | null;
  readonly enabled: boolean;
  readonly latestTurnSettled: boolean;
  readonly codexHomePath?: string | null;
  readonly providerOptions?: ProviderStartOptions | null;
  readonly textGenerationModelSelection?: ModelSelection | null;
  readonly initialIdleMs?: number;
  readonly refreshIdleMs?: number;
  readonly idleMs?: number;
}

export interface UseThreadRecapResult {
  readonly text: string | null;
  readonly status: "idle" | "pending" | "error";
  readonly updatedAt: string | null;
}

function hydrateThreadRecapCache(): Partial<Record<ThreadId, ThreadRecapCacheEntry>> {
  return Object.fromEntries(
    Object.entries(readPersistedThreadRecapCache()).map(([threadId, entry]) => [
      threadId,
      { ...entry, status: "idle" },
    ]),
  ) as Partial<Record<ThreadId, ThreadRecapCacheEntry>>;
}

// Debounces recap generation until a thread is quiet and the latest assistant output settled.
export function useThreadRecap(rawInput: UseThreadRecapInput): UseThreadRecapResult {
  // A thread of another computer is recapped by that computer: the request names the thread
  // and carries the text this window already shows, and the owner generates with its own
  // accounts from the thread's own folder and model. This window's folder, provider options,
  // codex home and model never go with it, and this computer's providers are never used.
  const environmentApi = useEnvironmentApi();
  const isPeerThread = environmentApi.kind === "peer";
  const input = rawInput;
  const [cacheByThreadId, setCacheByThreadId] =
    useState<Partial<Record<ThreadId, ThreadRecapCacheEntry>>>(hydrateThreadRecapCache);
  const inFlightSignatureByThreadIdRef = useRef<Partial<Record<ThreadId, string>>>({});
  const failedSignatureByThreadIdRef = useRef<Partial<Record<ThreadId, string>>>({});
  const latestSourceSignatureByThreadIdRef = useRef<Partial<Record<ThreadId, string>>>({});
  const thread = input.thread ?? null;
  const cacheEntry = thread ? cacheByThreadId[thread.id] : undefined;
  // Keep recap input derivation off the render hot path unless a visible panel can generate.
  const shouldPrepareRecapSource = input.enabled && input.latestTurnSettled && thread !== null;
  const idleMs = resolveThreadRecapIdleMs({
    hasExistingRecap: Boolean(cacheEntry?.text),
    idleMsOverride: input.idleMs,
    initialIdleMsOverride: input.initialIdleMs,
    refreshIdleMsOverride: input.refreshIdleMs,
  });
  const threadMessages = thread?.messages;
  const hasStreamingAssistant =
    shouldPrepareRecapSource && threadMessages
      ? threadMessages.some((message) => message.role === "assistant" && message.streaming)
      : false;
  const shouldDeriveRecapSource = shouldPrepareRecapSource && !hasStreamingAssistant;

  const source =
    !thread || !shouldDeriveRecapSource
      ? null
      : deriveThreadRecapSource({
          thread,
          previousCoveredMessageId: cacheEntry?.coveredMessageId ?? null,
          hasPreviousRecap: Boolean(cacheEntry?.text),
        });
  const sourceHasNewMaterial = source?.hasNewMaterial ?? false;
  const sourceSignature = source?.signature ?? null;
  const sourceNewMaterial = source?.newMaterial ?? "";
  const sourceCurrentState = source?.currentState ?? "";
  const sourceLatestMessageId = source?.latestMessageId ?? null;
  const threadId = thread?.id ?? null;
  const sourcePayloadRef = useRef({
    newMaterial: sourceNewMaterial,
    currentState: sourceCurrentState,
    latestMessageId: sourceLatestMessageId,
  });
  useEffect(() => {
    if (threadId && sourceSignature) {
      latestSourceSignatureByThreadIdRef.current[threadId] = sourceSignature;
    }
  }, [threadId, sourceSignature]);

  useEffect(() => {
    sourcePayloadRef.current = {
      newMaterial: sourceNewMaterial,
      currentState: sourceCurrentState,
      latestMessageId: sourceLatestMessageId,
    };
  }, [sourceCurrentState, sourceLatestMessageId, sourceNewMaterial]);

  useEffect(() => {
    if (
      !shouldScheduleThreadRecapGeneration({
        cachedSourceSignature: cacheEntry?.sourceSignature,
        // The owner resolves a peer thread's folder from the thread; there is none to name here.
        cwd: isPeerThread ? threadId : input.cwd,
        enabled: input.enabled,
        failedSourceSignature: threadId
          ? failedSignatureByThreadIdRef.current[threadId]
          : undefined,
        hasStreamingAssistant,
        inFlightSourceSignature: threadId
          ? inFlightSignatureByThreadIdRef.current[threadId]
          : undefined,
        latestTurnSettled: input.latestTurnSettled,
        sourceHasNewMaterial,
        sourceSignature,
        threadId,
      })
    ) {
      return;
    }

    const cwd = input.cwd;
    const scheduledThreadId = threadId;
    const scheduledSourceSignature = sourceSignature;
    if ((!isPeerThread && !cwd) || !scheduledThreadId || !scheduledSourceSignature) {
      return;
    }

    const timeoutId = window.setTimeout(() => {
      const payload = sourcePayloadRef.current;
      const api = isPeerThread ? null : readNativeApi();
      if (!isPeerThread && !api) {
        return;
      }

      const releaseSupersededRequest = () => {
        const newerRequestInFlight =
          inFlightSignatureByThreadIdRef.current[scheduledThreadId] !== undefined;
        setCacheByThreadId((current) => {
          const entry = current[scheduledThreadId];
          const next = releaseSupersededThreadRecapStatus(entry, newerRequestInFlight);
          return next === entry || !next ? current : { ...current, [scheduledThreadId]: next };
        });
      };

      inFlightSignatureByThreadIdRef.current[scheduledThreadId] = scheduledSourceSignature;
      setCacheByThreadId((current) => ({
        ...current,
        [scheduledThreadId]: {
          text: current[scheduledThreadId]?.text ?? "",
          coveredMessageId: current[scheduledThreadId]?.coveredMessageId ?? null,
          sourceSignature: current[scheduledThreadId]?.sourceSignature ?? "",
          status: "pending",
          updatedAt: current[scheduledThreadId]?.updatedAt ?? null,
        },
      }));

      const recapRequest: Promise<ServerGenerateThreadRecapResult> =
        isPeerThread || !api || !cwd
          ? environmentApi.request<ServerGenerateThreadRecapResult>(
              WS_METHODS.serverGenerateThreadRecap,
              {
                threadId: scheduledThreadId,
                newMaterial: payload.newMaterial,
                currentState: payload.currentState,
                ...(cacheEntry?.text ? { previousRecap: cacheEntry.text } : {}),
              },
              { timeoutMs: null },
            )
          : api.server.generateThreadRecap({
              cwd,
              newMaterial: payload.newMaterial,
              currentState: payload.currentState,
              ...(cacheEntry?.text ? { previousRecap: cacheEntry.text } : {}),
              ...(input.codexHomePath ? { codexHomePath: input.codexHomePath } : {}),
              ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
              ...(input.textGenerationModelSelection
                ? { textGenerationModelSelection: input.textGenerationModelSelection }
                : {}),
            });
      void recapRequest
        .then((result) => {
          const isCurrentSource =
            latestSourceSignatureByThreadIdRef.current[scheduledThreadId] ===
            scheduledSourceSignature;
          if (
            inFlightSignatureByThreadIdRef.current[scheduledThreadId] === scheduledSourceSignature
          ) {
            delete inFlightSignatureByThreadIdRef.current[scheduledThreadId];
          }
          if (
            failedSignatureByThreadIdRef.current[scheduledThreadId] === scheduledSourceSignature
          ) {
            delete failedSignatureByThreadIdRef.current[scheduledThreadId];
          }
          if (!isCurrentSource) {
            releaseSupersededRequest();
            return;
          }
          const persistedEntry = {
            text: result.recap,
            coveredMessageId: payload.latestMessageId,
            sourceSignature: scheduledSourceSignature,
            updatedAt: new Date().toISOString(),
          } satisfies PersistedThreadRecap;
          setCacheByThreadId((current) => ({
            ...current,
            [scheduledThreadId]: { ...persistedEntry, status: "idle" },
          }));
          persistThreadRecapCache(
            upsertPersistedThreadRecap(
              readPersistedThreadRecapCache(),
              scheduledThreadId,
              persistedEntry,
            ),
          );
        })
        .catch((error: unknown) => {
          const isCurrentSource =
            latestSourceSignatureByThreadIdRef.current[scheduledThreadId] ===
            scheduledSourceSignature;
          if (
            inFlightSignatureByThreadIdRef.current[scheduledThreadId] === scheduledSourceSignature
          ) {
            delete inFlightSignatureByThreadIdRef.current[scheduledThreadId];
          }
          if (!isCurrentSource) {
            releaseSupersededRequest();
            return;
          }
          failedSignatureByThreadIdRef.current[scheduledThreadId] = scheduledSourceSignature;
          console.warn("Failed to generate thread recap", error);
          setCacheByThreadId((current) => ({
            ...current,
            [scheduledThreadId]: {
              text: current[scheduledThreadId]?.text ?? "",
              coveredMessageId: current[scheduledThreadId]?.coveredMessageId ?? null,
              sourceSignature: current[scheduledThreadId]?.sourceSignature ?? "",
              status: "error",
              updatedAt: current[scheduledThreadId]?.updatedAt ?? null,
            },
          }));
        });
    }, idleMs);

    return () => window.clearTimeout(timeoutId);
  }, [
    cacheEntry?.sourceSignature,
    cacheEntry?.text,
    environmentApi,
    hasStreamingAssistant,
    idleMs,
    input.codexHomePath,
    input.cwd,
    input.enabled,
    input.initialIdleMs,
    input.latestTurnSettled,
    input.providerOptions,
    input.refreshIdleMs,
    input.textGenerationModelSelection,
    isPeerThread,
    sourceHasNewMaterial,
    sourceSignature,
    threadId,
  ]);

  return {
    text: cacheEntry?.text ? cacheEntry.text : null,
    status: cacheEntry?.status ?? "idle",
    updatedAt: cacheEntry?.updatedAt ?? null,
  };
}
