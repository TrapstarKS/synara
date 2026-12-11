// FILE: peerProjectAgentApi.ts
// Purpose: The Hub (`projectAgent`) API of one environment. This window's own environment uses
//          its NativeApi unchanged; a paired computer's Hubs are read through that computer's
//          relay with the same method names, so the Hub surface reads one shape for both.
//          Writes are sent too (the owning server refuses what a peer may not do), but the
//          Hub surface hides those controls first (`PEER_HUB_READ_METHODS`).
// Layer: Peer data

import { WS_CHANNELS, WS_METHODS, type NativeApi } from "@synara/contracts";

import type { EnvironmentApi } from "./environmentApi";

export type ProjectAgentApi = NativeApi["projectAgent"];

/** The projectAgent calls a paired computer's server answers (everything the Hub view reads). */
export const PEER_HUB_READ_METHODS = [
  "getOverview",
  "listSummaries",
  "listProposals",
  "listTasks",
  "listEvidence",
  "listThreadIndex",
  "listActivity",
  "listDocuments",
  "readDocument",
] as const satisfies ReadonlyArray<keyof ProjectAgentApi>;

const PROJECT_AGENT_METHODS = {
  getOverview: WS_METHODS.projectAgentGetOverview,
  listSummaries: WS_METHODS.projectAgentListSummaries,
  configure: WS_METHODS.projectAgentConfigure,
  resolveProposal: WS_METHODS.projectAgentResolveProposal,
  listProposals: WS_METHODS.projectAgentListProposals,
  linkProject: WS_METHODS.projectAgentLinkProject,
  unlinkProject: WS_METHODS.projectAgentUnlinkProject,
  moveThreadToHub: WS_METHODS.projectAgentMoveThreadToHub,
  pauseGroup: WS_METHODS.projectAgentPauseGroup,
  resumeGroup: WS_METHODS.projectAgentResumeGroup,
  archiveGroup: WS_METHODS.projectAgentArchiveGroup,
  unarchiveGroup: WS_METHODS.projectAgentUnarchiveGroup,
  restartCoordinator: WS_METHODS.projectAgentRestartCoordinator,
  clearGroup: WS_METHODS.projectAgentClearGroup,
  deleteGroup: WS_METHODS.projectAgentDeleteGroup,
  resolveWorker: WS_METHODS.projectAgentResolveWorker,
  startGoal: WS_METHODS.projectAgentStartGoal,
  updateGoal: WS_METHODS.projectAgentUpdateGoal,
  pauseGoal: WS_METHODS.projectAgentPauseGoal,
  resumeGoal: WS_METHODS.projectAgentResumeGoal,
  stopGoal: WS_METHODS.projectAgentStopGoal,
  listTasks: WS_METHODS.projectAgentListTasks,
  createTask: WS_METHODS.projectAgentCreateTask,
  updateTask: WS_METHODS.projectAgentUpdateTask,
  listEvidence: WS_METHODS.projectAgentListEvidence,
  listThreadIndex: WS_METHODS.projectAgentListThreadIndex,
  excludeThread: WS_METHODS.projectAgentExcludeThread,
  backfillSummaries: WS_METHODS.projectAgentBackfillSummaries,
  listActivity: WS_METHODS.projectAgentListActivity,
  listDocuments: WS_METHODS.projectAgentListDocuments,
  readDocument: WS_METHODS.projectAgentReadDocument,
  writeDocument: WS_METHODS.projectAgentWriteDocument,
  exportDocuments: WS_METHODS.projectAgentExportDocuments,
  refreshDigest: WS_METHODS.projectAgentRefreshDigest,
} as const satisfies Partial<Record<keyof ProjectAgentApi, string>>;

const PROJECT_AGENT_LIBRARY_METHODS = {
  list: WS_METHODS.projectAgentLibraryList,
  mkdir: WS_METHODS.projectAgentLibraryMkdir,
  rename: WS_METHODS.projectAgentLibraryRename,
  delete: WS_METHODS.projectAgentLibraryDelete,
  history: WS_METHODS.projectAgentLibraryHistory,
  restore: WS_METHODS.projectAgentLibraryRestore,
  status: WS_METHODS.projectAgentLibraryStatus,
} as const;

/** Exposed for tests: the wire method each projectAgent call uses. */
export const PROJECT_AGENT_WS_METHODS = {
  ...PROJECT_AGENT_METHODS,
  ...Object.fromEntries(
    Object.entries(PROJECT_AGENT_LIBRARY_METHODS).map(([name, method]) => [
      `library.${name}`,
      method,
    ]),
  ),
} as Readonly<Record<string, string>>;

/** The Hub API over one paired computer's relay. */
export function createPeerProjectAgentApi(environment: EnvironmentApi): ProjectAgentApi {
  const call = (method: string) => (input?: unknown) => environment.request(method, input ?? {});
  const api: Record<string, unknown> = {};
  for (const [name, method] of Object.entries(PROJECT_AGENT_METHODS)) api[name] = call(method);
  api.library = Object.fromEntries(
    Object.entries(PROJECT_AGENT_LIBRARY_METHODS).map(([name, method]) => [name, call(method)]),
  );
  // Starting the stream is a request; its events arrive on the Hub channel for this relay.
  api.subscribe = async (input: { projectId: string }) => {
    await environment.request(WS_METHODS.subscribeProjectAgentEvents, input);
  };
  // The relay's stream ends with the relay connection when the computer's chat closes.
  api.unsubscribe = async () => {};
  api.onEvent = (listener: (event: never) => void) =>
    environment.subscribe(WS_CHANNELS.projectAgentEvent, (message) =>
      listener(message.data as never),
    );
  return api as unknown as ProjectAgentApi;
}

const peerApiByEnvironment = new WeakMap<EnvironmentApi, ProjectAgentApi>();

/**
 * The Hub API of `environment`: its NativeApi's for this window's own computer (undefined until
 * that is ready), the relay's for a paired computer. Stable per handle.
 */
export function readEnvironmentProjectAgentApi(
  environment: EnvironmentApi,
): ProjectAgentApi | undefined {
  if (environment.kind === "local") return environment.readNativeApi()?.projectAgent;
  let api = peerApiByEnvironment.get(environment);
  if (!api) {
    api = createPeerProjectAgentApi(environment);
    peerApiByEnvironment.set(environment, api);
  }
  return api;
}
