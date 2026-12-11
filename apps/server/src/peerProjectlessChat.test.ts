import { ClientOrchestrationCommand } from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import { Path } from "effect";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import {
  isPeerProjectlessChatCreate,
  peerChatProjectId,
  planPeerProjectlessChat,
} from "./peerProjectlessChat";

const path = Effect.runSync(Path.Path.asEffect().pipe(Effect.provide(Path.layer)));

const threadCreate = (overrides: Record<string, unknown> = {}) =>
  Schema.decodeUnknownSync(ClientOrchestrationCommand)({
    type: "thread.create",
    commandId: "cmd-create",
    threadId: "thread-1",
    projectId: PEER_PROJECTLESS_CHAT_PROJECT_ID,
    title: "Plan the launch",
    modelSelection: { provider: "codex", model: "gpt-5" },
    runtimeMode: "approval-required",
    branch: null,
    worktreePath: null,
    createdAt: "2026-12-10T08:30:00.000Z",
    ...overrides,
  }) as Extract<ClientOrchestrationCommand, { type: "thread.create" }>;

describe("peer project-less chat", () => {
  it("recognises only a thread.create with the reserved project id", () => {
    expect(isPeerProjectlessChatCreate(threadCreate())).toBe(true);
    expect(isPeerProjectlessChatCreate(threadCreate({ projectId: "project-1" }))).toBe(false);
  });

  it("plans a chat project inside the chats location and points the thread at it", () => {
    const command = threadCreate();
    const plan = planPeerProjectlessChat({ command, chatWorkspaceRoot: "/Users/o/Chats", path });
    expect(plan).not.toBeNull();
    expect(plan!.projectCreate).toMatchObject({
      type: "project.create",
      kind: "chat",
      projectId: peerChatProjectId(command.threadId),
      title: "Plan the launch",
      workspaceRoot: "/Users/o/Chats/2026-12-10/peer-thread-1",
      createWorkspaceRootIfMissing: true,
      defaultModelSelection: command.modelSelection,
    });
    expect(plan!.threadCreate).toEqual({
      ...command,
      projectId: peerChatProjectId(command.threadId),
    });
    // Replaying the same command plans the same ids, so the second press is idempotent.
    expect(planPeerProjectlessChat({ command, chatWorkspaceRoot: "/Users/o/Chats", path })).toEqual(
      plan,
    );
  });

  it("never lets the thread id walk out of the chats location", () => {
    const plan = planPeerProjectlessChat({
      command: threadCreate({ threadId: "../../etc/../x" }),
      chatWorkspaceRoot: "/Users/o/Chats",
      path,
    });
    const root = plan!.projectCreate.workspaceRoot;
    expect(root.startsWith("/Users/o/Chats/2026-12-10/peer-")).toBe(true);
    expect(root).not.toContain("..");
  });

  it("has no plan without a chats location", () => {
    expect(
      planPeerProjectlessChat({ command: threadCreate(), chatWorkspaceRoot: undefined, path }),
    ).toBeNull();
    expect(
      planPeerProjectlessChat({ command: threadCreate(), chatWorkspaceRoot: "  ", path }),
    ).toBeNull();
  });
});
