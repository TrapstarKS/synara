import { useTranslation } from "~/i18n";
// FILE: useThreadHandoff.ts
// Purpose: Hands a thread to another provider, in place or in a new thread.
// Layer: Web hook
// Exports: useThreadHandoff

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
  PROVIDER_DISPLAY_NAMES,
  type ModelSelection,
  type ProviderInstanceId,
  type ProviderKind,
} from "@synara/contracts";
import { useAppSettings } from "../appSettings";
import { useComposerDraftStore } from "../composerDraftStore";
import { useProviderStatusesForLocalConfig } from "./useProviderStatusesForLocalConfig";
import { useRefreshProviderStatusesNow } from "./useProviderStatusRefresh";
import {
  buildThreadHandoffImportedActivities,
  buildThreadHandoffImportedMessages,
  canContinueThreadHandoff,
  canCreateThreadHandoff,
  ProviderHandoffBackgroundTasksError,
  type ProviderHandoffOutcome,
  resolveProviderHandoffOutcome,
  resolveThreadHandoffModelSelection,
  resolveThreadHandoffTitle,
} from "../lib/threadHandoff";
import { resolveProviderSendAvailabilityWithRefresh } from "../lib/providerAvailability";
import { resolveProviderDiscoveryCwd } from "../lib/providerDiscovery";
import { providerModelsPrefetchQueryOptions } from "../lib/providerModelPrefetch";
import { serverConfigQueryOptions } from "../lib/serverReactQuery";
import { newCommandId, newThreadId } from "../lib/utils";
import { readNativeApi } from "../nativeApi";
import { useStore } from "../store";
import { getThreadFromState } from "../threadDerivation";
import { type Thread } from "../types";

// Provider startup (CLI spawn, auth, MCP) can take a while; past this the
// caller keeps the user's message and reports the handoff as still starting.
const PROVIDER_HANDOFF_OUTCOME_TIMEOUT_MS = 120_000;

function waitForProviderHandoffOutcome(
  threadId: Thread["id"],
  commandId: string,
): Promise<ProviderHandoffOutcome> {
  const read = () =>
    resolveProviderHandoffOutcome(getThreadFromState(useStore.getState(), threadId), commandId);
  const initial = read();
  if (initial.status !== "pending") {
    return Promise.resolve(initial);
  }
  return new Promise((resolve) => {
    const finish = (outcome: ProviderHandoffOutcome) => {
      window.clearTimeout(timeout);
      unsubscribe();
      resolve(outcome);
    };
    const unsubscribe = useStore.subscribe(() => {
      const outcome = read();
      if (outcome.status !== "pending") {
        finish(outcome);
      }
    });
    const timeout = window.setTimeout(
      () => finish({ status: "pending" }),
      PROVIDER_HANDOFF_OUTCOME_TIMEOUT_MS,
    );
  });
}

export function useThreadHandoff() {
  const { t } = useTranslation();

  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { settings } = useAppSettings();
  const serverConfigQuery = useQuery(serverConfigQueryOptions());
  const projects = useStore((store) => store.projects);
  const syncServerShellSnapshot = useStore((store) => store.syncServerShellSnapshot);
  const providerStatuses = useProviderStatusesForLocalConfig();
  const refreshProviderStatuses = useRefreshProviderStatusesNow();

  // Shared by both Hand off destinations: the same preconditions, target
  // availability check, and target model selection.
  const prepareThreadHandoff = async (
    thread: Thread,
    targetProvider: ProviderKind,
    targetProviderInstanceId?: ProviderInstanceId,
  ) => {
    const api = readNativeApi();
    if (!api) {
      throw new Error(t("common:nativeAPINotFound"));
    }

    const project = projects.find((entry) => entry.id === thread.projectId);
    if (!project) {
      throw new Error(t("common:projectNotFoundForHandoffThread"));
    }

    if (!canCreateThreadHandoff({ thread })) {
      throw new Error(t("common:thisThreadCannotBeHandedOffYet"));
    }
    const sourceProvider = thread.session?.provider ?? thread.modelSelection.provider;
    const sourceProviderInstanceId =
      thread.session?.providerInstanceId ?? thread.modelSelection.instanceId ?? sourceProvider;
    const targetInstanceId = targetProviderInstanceId ?? targetProvider;
    if (targetProvider === sourceProvider && targetInstanceId === sourceProviderInstanceId) {
      throw new Error(t("common:thisHandoffTargetIsNotAvailableForTheCurrent"));
    }
    const targetAvailability = await resolveProviderSendAvailabilityWithRefresh({
      provider: targetProvider,
      ...(targetProviderInstanceId ? { instanceId: targetProviderInstanceId } : {}),
      statuses: providerStatuses,
      refreshStatuses: () => refreshProviderStatuses({ silent: true }),
    });
    if (!targetAvailability.usable) {
      throw new Error(
        targetAvailability.usable
          ? t("common:thisHandoffTargetIsNotAvailableForTheCurrent")
          : targetAvailability.unavailableReason,
      );
    }

    const { stickyModelSelectionByProvider } = useComposerDraftStore.getState();
    // Pi has no built-in default model; without a remembered selection, use
    // the first model the target reports.
    let discoveredFallbackModel: string | null = null;
    if (
      targetProvider === "pi" &&
      stickyModelSelectionByProvider[targetInstanceId]?.provider !== "pi" &&
      project.defaultModelSelection?.provider !== "pi"
    ) {
      const cwd = resolveProviderDiscoveryCwd({
        activeThreadWorktreePath: thread.worktreePath ?? null,
        activeProjectCwd: project.cwd ?? null,
        serverCwd: serverConfigQuery.data?.cwd ?? null,
      });
      const discovered = await queryClient.fetchQuery(
        providerModelsPrefetchQueryOptions({
          provider: "pi",
          ...(targetProviderInstanceId ? { instanceId: targetProviderInstanceId } : {}),
          settings,
          cwd,
          priority: "prefetch",
        }),
      );
      discoveredFallbackModel = discovered.models[0]?.slug ?? null;
    }
    const modelSelection = resolveThreadHandoffModelSelection({
      sourceThread: thread,
      targetProvider,
      targetProviderInstanceId,
      projectDefaultModelSelection: project.defaultModelSelection,
      stickyModelSelectionByProvider,
      discoveredFallbackModel,
    });
    return { api, modelSelection };
  };

  // Keeps the thread (id, transcript, project, worktree) and switches who runs
  // its next turn. The server starts the target session, records the handoff in
  // the timeline, and restores the source selection if the target cannot start.
  // Resolves once the target is up; throws when it failed or is still starting,
  // so a caller holding a message keeps it.
  const continueThreadHandoff = async (
    thread: Thread,
    targetProvider: ProviderKind,
    targetProviderInstanceId?: ProviderInstanceId,
    // The model picked in the composer; the header menu leaves it to the
    // same default the new-thread handoff uses.
    explicitModelSelection?: ModelSelection,
    // Set only from an explicit user choice: ends the source's background tasks.
    options?: { readonly stopBackgroundTasks?: boolean },
  ): Promise<void> => {
    if (
      !canContinueThreadHandoff({
        sourceProvider: thread.session?.provider ?? thread.modelSelection.provider,
        sourceProviderInstanceId:
          thread.session?.providerInstanceId ?? thread.modelSelection.instanceId,
        targetProvider,
        targetProviderInstanceId,
      })
    ) {
      throw new Error(t("common:handOffToANewThreadToSwitchBetween"));
    }
    const prepared = await prepareThreadHandoff(thread, targetProvider, targetProviderInstanceId);
    const modelSelection = explicitModelSelection ?? prepared.modelSelection;
    const commandId = newCommandId();
    // The composer shows the provider the next message goes to.
    useComposerDraftStore.getState().setModelSelectionAndSticky(thread.id, modelSelection);
    await prepared.api.orchestration.dispatchCommand({
      type: "thread.meta.update",
      commandId,
      threadId: thread.id,
      modelSelection,
      providerHandoff: true,
      ...(options?.stopBackgroundTasks ? { providerHandoffStopsBackgroundTasks: true } : {}),
    });
    const outcome = await waitForProviderHandoffOutcome(thread.id, commandId);
    const targetName = PROVIDER_DISPLAY_NAMES[targetProvider] ?? targetProvider;
    if (outcome.status === "failed" && outcome.blockedByBackgroundTasks) {
      throw new ProviderHandoffBackgroundTasksError(thread.modelSelection.provider, targetProvider);
    }
    if (outcome.status === "failed") {
      throw new Error(t("common:couldNotStart", { value0: targetName, value1: outcome.detail }));
    }
    if (outcome.status === "pending") {
      throw new Error(t("common:isStillStartingTryAgainOnceItIsReady", { value0: targetName }));
    }
  };

  const createThreadHandoff = async (
    thread: Thread,
    targetProvider: ProviderKind,
    targetProviderInstanceId?: ProviderInstanceId,
  ): Promise<Thread["id"]> => {
    const { api, modelSelection } = await prepareThreadHandoff(
      thread,
      targetProvider,
      targetProviderInstanceId,
    );

    const nextThreadId = newThreadId();
    const createdAt = new Date().toISOString();
    const importedMessages = buildThreadHandoffImportedMessages(thread);
    const importedActivities = buildThreadHandoffImportedActivities(thread);
    const { copyTransferableComposerState } = useComposerDraftStore.getState();

    await api.orchestration.dispatchCommand({
      type: "thread.handoff.create",
      commandId: newCommandId(),
      threadId: nextThreadId,
      sourceThreadId: thread.id,
      projectId: thread.projectId,
      title: resolveThreadHandoffTitle(thread),
      modelSelection,
      runtimeMode: thread.runtimeMode,
      interactionMode: thread.interactionMode,
      envMode: thread.envMode ?? (thread.worktreePath ? "worktree" : "local"),
      branch: thread.branch,
      worktreePath: thread.worktreePath,
      workingDirectory: thread.workingDirectory ?? null,
      associatedWorktreePath: thread.associatedWorktreePath ?? thread.worktreePath ?? null,
      associatedWorktreeBranch: thread.associatedWorktreeBranch ?? thread.branch ?? null,
      associatedWorktreeRef:
        thread.associatedWorktreeRef ?? thread.associatedWorktreeBranch ?? thread.branch ?? null,
      createBranchFlowCompleted: thread.createBranchFlowCompleted ?? false,
      importedMessages: [...importedMessages],
      createdAt,
    });

    for (const activity of importedActivities) {
      await api.orchestration.dispatchCommand({
        type: "thread.activity.append",
        commandId: newCommandId(),
        threadId: nextThreadId,
        activity,
        createdAt,
      });
    }

    copyTransferableComposerState(thread.id, nextThreadId);

    const snapshot = await api.orchestration.getShellSnapshot();
    syncServerShellSnapshot(snapshot);
    await navigate({
      to: "/$threadId",
      params: { threadId: nextThreadId },
    });

    return nextThreadId;
  };

  return {
    continueThreadHandoff,
    createThreadHandoff,
  };
}
