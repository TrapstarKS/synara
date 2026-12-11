// FILE: peerProjectlessChat.ts
// Purpose: A paired computer's chat that belongs to no project, started the way a project-less
//          chat starts on this computer: its own folder under the default chats location, held
//          by a hidden `chat` project. The peer only sends the reserved project id
//          (`PEER_PROJECTLESS_CHAT_PROJECT_ID`); it never names a path, and the folder is
//          derived here from the chats root, the command's date and its thread id.
// Layer: Server peer-session policy (see peerSessionPolicy.ts and wsRpc.ts dispatchCommand)

import {
  CommandId,
  ProjectId,
  type ClientOrchestrationCommand,
  type OrchestrationCommand,
} from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import type { Path } from "effect";

type ThreadCreateCommand = Extract<ClientOrchestrationCommand, { type: "thread.create" }>;
type ProjectCreateCommand = Extract<OrchestrationCommand, { type: "project.create" }>;

export const PEER_PROJECTLESS_CHAT_UNAVAILABLE_MESSAGE =
  "This computer has no chats location, so a chat without a project cannot start here.";

/** True for the one `thread.create` shape that asks for a project-less chat. */
export function isPeerProjectlessChatCreate(
  command: ClientOrchestrationCommand,
): command is ThreadCreateCommand {
  return command.type === "thread.create" && command.projectId === PEER_PROJECTLESS_CHAT_PROJECT_ID;
}

/** The chat's own project id: stable per thread, so a replayed create finds the same project. */
export function peerChatProjectId(threadId: string): ProjectId {
  return ProjectId.makeUnsafe(`peer-chat-${threadId}`);
}

/** Folder-safe fragment of the thread id (alphanumerics and dashes only, bounded). */
function folderSegment(threadId: string): string {
  const cleaned = threadId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36)
    .replace(/-+$/g, "");
  return cleaned.length > 0 ? cleaned : "chat";
}

function dateSegment(createdAt: string): string {
  // `createdAt` is a validated ISO instant; anything else falls back to the epoch day.
  return /^\d{4}-\d{2}-\d{2}/.test(createdAt) ? createdAt.slice(0, 10) : "1970-01-01";
}

export interface PeerProjectlessChatPlan {
  /** Creates the chat's own folder project, deferred scaffolding included. */
  readonly projectCreate: ProjectCreateCommand;
  /** The peer's `thread.create`, pointed at that project. */
  readonly threadCreate: ThreadCreateCommand;
}

/**
 * Plans the project and thread of a project-less peer chat, or null when the chats location is
 * unknown. The folder lies strictly inside the chats location: the segments are derived from a
 * date and the thread id with every separator removed.
 */
export function planPeerProjectlessChat(input: {
  readonly command: ThreadCreateCommand;
  readonly chatWorkspaceRoot: string | undefined;
  readonly path: Path.Path;
}): PeerProjectlessChatPlan | null {
  const root = input.chatWorkspaceRoot?.trim();
  if (!root) return null;
  const { command } = input;
  const projectId = peerChatProjectId(command.threadId);
  const workspaceRoot = input.path.join(
    root,
    dateSegment(command.createdAt),
    `peer-${folderSegment(command.threadId)}`,
  );
  return {
    projectCreate: {
      type: "project.create",
      // Derived from the thread command, so replaying the same create is idempotent.
      commandId: CommandId.makeUnsafe(`${command.commandId}:peer-chat-project`),
      projectId,
      kind: "chat",
      title: command.title,
      workspaceRoot,
      createWorkspaceRootIfMissing: true,
      defaultModelSelection: command.modelSelection,
      isPinned: false,
      createdAt: command.createdAt,
    },
    threadCreate: { ...command, projectId },
  };
}
