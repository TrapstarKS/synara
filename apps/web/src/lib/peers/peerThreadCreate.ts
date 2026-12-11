// Starting a thread on another computer from this window (DEV-56). The window
// talks to the peer only through its own server's `/peers/<environmentId>/ws`
// relay; the renderer never sees peer credentials. This command carries no paths and no
// provider start options; the remote server strips what a peer may not set (DEV-26). Model
// traits (effort, fast mode, context window) and the chosen access mode do travel, as in a
// local chat.
import {
  CommandId,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationProjectShell,
  type OrchestrationShellSnapshot,
  ORCHESTRATION_WS_METHODS,
  type ProjectId,
  type ProviderListModelsResult,
  type RuntimeMode,
  type ServerGetEnvironmentResult,
  ThreadId,
  WS_METHODS,
} from "@synara/contracts";
import { randomUUID } from "../utils";
import type { ProjectCatalog, RemoteProjectCandidate } from "../projectCatalog/model";
import { WsTransport, rawSocketUrl } from "../../wsTransport";

/** The request surface a peer handle offers; matches `WsTransport["request"]`. */
export type PeerRequest = <T = unknown>(method: string, params?: unknown) => Promise<T>;

export interface PeerRequestHandle {
  readonly request: PeerRequest;
  dispose(): void;
}

/** Opens a request handle on the peer relay. Injected in tests. */
export type OpenPeerRequest = (environmentId: EnvironmentId) => PeerRequestHandle;

/** The relay URL on the window's own server, keeping its origin and query. */
export function peerRelaySocketUrl(
  environmentId: EnvironmentId,
  baseUrl: string = rawSocketUrl(null),
): string {
  const url = new URL(baseUrl);
  url.pathname = `/peers/${encodeURIComponent(environmentId)}/ws`;
  url.hash = "";
  return url.toString();
}

export const openDefaultPeerRequest: OpenPeerRequest = (environmentId) => {
  const transport = new WsTransport(peerRelaySocketUrl(environmentId));
  return {
    request: (method, params) => transport.request(method, params),
    dispose: () => void transport.dispose(),
  };
};

/** The same-window route for a thread on another computer (DEV-43). */
export function peerThreadPath(environmentId: EnvironmentId, threadId: ThreadId): string {
  return `/computers/${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}

export const PEER_THREAD_DEFAULT_TITLE = "New thread";

/**
 * Builds `thread.create` for a peer. `runtimeMode` is the access mode the person chose for the
 * chat (the owner lets a paired computer set it, as on the owning computer); no branch,
 * worktree, working directory, provider options or computer control is ever sent, and a chat
 * without a project sends only the reserved project id, never a path.
 */
export function buildPeerThreadCreateCommand(input: {
  /** `PEER_PROJECTLESS_CHAT_PROJECT_ID` starts a chat without a project on that computer. */
  projectId: ProjectId;
  /** The access mode the person chose; approval-required when none was. */
  runtimeMode?: RuntimeMode;
  modelSelection: ModelSelection;
  title?: string;
  threadId?: ThreadId;
  commandId?: CommandId;
  createdAt?: string;
}) {
  return {
    type: "thread.create" as const,
    commandId: input.commandId ?? CommandId.makeUnsafe(randomUUID()),
    threadId: input.threadId ?? ThreadId.makeUnsafe(randomUUID()),
    projectId: input.projectId,
    title: input.title?.trim() || PEER_THREAD_DEFAULT_TITLE,
    // Effort and the other model traits travel with the model, like a local chat's.
    modelSelection: {
      provider: input.modelSelection.provider,
      instanceId: input.modelSelection.instanceId,
      model: input.modelSelection.model,
      ...(input.modelSelection.options ? { options: input.modelSelection.options } : {}),
    } as ModelSelection,
    runtimeMode: input.runtimeMode ?? ("approval-required" as const),
    interactionMode: "default" as const,
    branch: null,
    worktreePath: null,
    createdAt: input.createdAt ?? new Date().toISOString(),
  };
}

/** Projects a peer can host a new thread in: real projects only, in its order. */
export function selectPeerProjects(
  snapshot: Pick<OrchestrationShellSnapshot, "projects">,
): OrchestrationProjectShell[] {
  return snapshot.projects.filter((project) => project.kind === "project");
}

/**
 * Remote candidates for the repository-identity suggestion. Repository URLs come only
 * from what the local catalog already observed for that computer; the peer is never
 * asked for paths or git remotes.
 */
export function peerProjectCandidates(
  catalog: ProjectCatalog,
  environmentId: EnvironmentId,
  projects: readonly OrchestrationProjectShell[],
): RemoteProjectCandidate[] {
  return projects.map((project) => ({
    projectId: project.id,
    name: project.title,
    repositoryUrls:
      catalog.checkouts.find(
        (checkout) =>
          !checkout.missing &&
          checkout.environmentId === environmentId &&
          checkout.projectId === project.id,
      )?.repositoryUrls ?? [],
  }));
}

/** The local project's repository URLs, as the catalog last observed them. */
export function localProjectRepositoryUrls(
  catalog: ProjectCatalog,
  environmentId: EnvironmentId | null,
  projectId: string | null,
): readonly string[] {
  if (!environmentId || !projectId) return [];
  return (
    catalog.checkouts.find(
      (checkout) =>
        !checkout.missing &&
        checkout.environmentId === environmentId &&
        checkout.projectId === projectId,
    )?.repositoryUrls ?? []
  );
}

export interface PeerCreateContext {
  readonly projects: OrchestrationProjectShell[];
  readonly supportsRepositoryIdentity: boolean;
}

/** Reads what the picker needs from the peer: its projects and its capabilities. */
export async function loadPeerCreateContext(request: PeerRequest): Promise<PeerCreateContext> {
  const [snapshot, environment] = await Promise.all([
    request<OrchestrationShellSnapshot>(ORCHESTRATION_WS_METHODS.getShellSnapshot),
    request<ServerGetEnvironmentResult>(WS_METHODS.serverGetEnvironment, {}),
  ]);
  return {
    projects: selectPeerProjects(snapshot),
    supportsRepositoryIdentity: environment.capabilities.repositoryIdentity,
  };
}

/** The peer's models for the project's provider instance (`providerListModels`). */
export async function loadPeerModels(
  request: PeerRequest,
  selection: Pick<ModelSelection, "provider" | "instanceId">,
): Promise<ProviderListModelsResult["models"]> {
  const result = await request<ProviderListModelsResult>(WS_METHODS.providerListModels, {
    provider: selection.provider,
    instanceId: selection.instanceId,
    refresh: "if-stale",
  });
  return result.models;
}

/** Sends `thread.create` to the peer and returns the created thread's id. */
export async function createPeerThread(
  request: PeerRequest,
  input: Parameters<typeof buildPeerThreadCreateCommand>[0],
): Promise<ThreadId> {
  const command = buildPeerThreadCreateCommand(input);
  await request(ORCHESTRATION_WS_METHODS.dispatchCommand, { command });
  return command.threadId;
}
