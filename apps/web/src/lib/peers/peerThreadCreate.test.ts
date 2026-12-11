import {
  ClientOrchestrationCommand,
  CommandId,
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type ModelSelection,
  type OrchestrationProjectShell,
} from "@synara/contracts";
import { PEER_PROJECTLESS_CHAT_PROJECT_ID } from "@synara/shared/peerSessionPolicy";
import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";
import { emptyCatalog, suggestRemoteProject, type ProjectCatalog } from "../projectCatalog/model";
import {
  buildPeerThreadCreateCommand,
  createPeerThread,
  loadPeerCreateContext,
  loadPeerModels,
  localProjectRepositoryUrls,
  peerProjectCandidates,
  peerRelaySocketUrl,
  peerThreadPath,
  selectPeerProjects,
  type PeerRequest,
} from "./peerThreadCreate";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const LOCAL = EnvironmentId.makeUnsafe("env-local");
const selection = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
  options: { effort: "high" },
} as unknown as ModelSelection;

function project(id: string, overrides: Partial<OrchestrationProjectShell> = {}) {
  return {
    id: ProjectId.makeUnsafe(id),
    kind: "project",
    title: `Project ${id}`,
    workspaceRoot: `/remote/${id}`,
    defaultModelSelection: selection,
    scripts: [],
    isPinned: false,
    spaceId: null,
    additionalFolders: [],
    createdAt: "2026-12-09T00:00:00.000Z",
    updatedAt: "2026-12-09T00:00:00.000Z",
    ...overrides,
  } as OrchestrationProjectShell;
}

function checkout(environmentId: string, projectId: string, urls: string[], missing = false) {
  return {
    environmentId,
    projectId,
    name: projectId,
    cwd: `/x/${projectId}`,
    hostName: "host",
    channel: "local",
    observedAt: "2026-12-09T00:00:00.000Z",
    repositoryUrls: urls,
    ...(missing ? { missing: true } : {}),
  };
}

describe("buildPeerThreadCreateCommand", () => {
  const command = buildPeerThreadCreateCommand({
    projectId: ProjectId.makeUnsafe("p1"),
    modelSelection: selection,
    threadId: ThreadId.makeUnsafe("t1"),
    commandId: CommandId.makeUnsafe("c1"),
    createdAt: "2026-12-09T00:00:00.000Z",
  });

  it("decodes as a client thread.create", () => {
    const decoded = Schema.decodeUnknownSync(ClientOrchestrationCommand)(command);
    expect(decoded.type).toBe("thread.create");
  });

  it("carries the access mode the person chose", () => {
    for (const runtimeMode of ["approval-required", "auto", "full-access"] as const) {
      expect(
        buildPeerThreadCreateCommand({
          projectId: ProjectId.makeUnsafe("p1"),
          modelSelection: selection,
          runtimeMode,
        }).runtimeMode,
      ).toBe(runtimeMode);
    }
  });

  it("starts a chat without a project with only the reserved project id", () => {
    const chat = buildPeerThreadCreateCommand({
      projectId: PEER_PROJECTLESS_CHAT_PROJECT_ID,
      modelSelection: selection,
    });
    expect(Schema.decodeUnknownSync(ClientOrchestrationCommand)(chat)).toMatchObject({
      type: "thread.create",
      projectId: PEER_PROJECTLESS_CHAT_PROJECT_ID,
    });
    expect(chat).not.toHaveProperty("workingDirectory");
  });

  it("asks for approval-required by default and sends no paths, provider options or computer control", () => {
    expect(command.runtimeMode).toBe("approval-required");
    expect(command.branch).toBeNull();
    expect(command.worktreePath).toBeNull();
    for (const field of [
      "workingDirectory",
      "associatedWorktreePath",
      "associatedWorktreeBranch",
      "associatedWorktreeRef",
      "envMode",
      "providerOptions",
      "enableComputerControl",
      "computerControlMode",
      "computerControlGeneration",
    ]) {
      expect(command).not.toHaveProperty(field);
    }
  });

  it("keeps the model with its traits (effort) and nothing else from the selection", () => {
    expect(command.modelSelection).toEqual({
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      model: "claude-opus-5-5",
      options: { effort: "high" },
    });
    expect("providerOptions" in command).toBe(false);
  });

  it("falls back to the default title and fresh ids", () => {
    const fresh = buildPeerThreadCreateCommand({
      projectId: ProjectId.makeUnsafe("p1"),
      modelSelection: selection,
      title: "   ",
    });
    expect(fresh.title).toBe("New thread");
    expect(fresh.threadId).not.toBe(command.threadId);
    expect(fresh.commandId).not.toBe(command.commandId);
  });
});

describe("peer addressing", () => {
  it("builds the relay URL on the window server", () => {
    expect(peerRelaySocketUrl(PEER, "ws://127.0.0.1:58091/ws?token=abc#x")).toBe(
      "ws://127.0.0.1:58091/peers/env-peer/ws?token=abc",
    );
  });

  it("routes to the same-window peer thread path", () => {
    expect(peerThreadPath(EnvironmentId.makeUnsafe("a/b"), ThreadId.makeUnsafe("t 1"))).toBe(
      "/computers/a%2Fb/t%201",
    );
  });
});

describe("peer requests", () => {
  it("dispatches thread.create wrapped like the native API and returns its thread id", async () => {
    const request = vi.fn(async () => ({ sequence: 1 })) as unknown as PeerRequest;
    const threadId = await createPeerThread(request, {
      projectId: ProjectId.makeUnsafe("p1"),
      modelSelection: selection,
      threadId: ThreadId.makeUnsafe("t9"),
    });
    expect(threadId).toBe("t9");
    expect(request).toHaveBeenCalledWith(ORCHESTRATION_WS_METHODS.dispatchCommand, {
      command: expect.objectContaining({ type: "thread.create", threadId: "t9" }),
    });
  });

  it("propagates a refused dispatch", async () => {
    const request = vi.fn(async () => {
      throw new Error("denied");
    }) as unknown as PeerRequest;
    await expect(
      createPeerThread(request, {
        projectId: ProjectId.makeUnsafe("p1"),
        modelSelection: selection,
      }),
    ).rejects.toThrow("denied");
  });

  it("loads projects and the repository-identity capability", async () => {
    const request = vi.fn(async (method: string) =>
      method === ORCHESTRATION_WS_METHODS.getShellSnapshot
        ? { projects: [project("p1"), project("c1", { kind: "chat" })] }
        : { capabilities: { repositoryIdentity: true } },
    ) as unknown as PeerRequest;
    const context = await loadPeerCreateContext(request);
    expect(context.projects.map((item) => item.id)).toEqual(["p1"]);
    expect(context.supportsRepositoryIdentity).toBe(true);
    expect(request).toHaveBeenCalledWith(WS_METHODS.serverGetEnvironment, {});
  });

  it("lists the peer's models for the project's provider instance only", async () => {
    const request = vi.fn(async () => ({
      models: [{ slug: "m1", name: "Model 1" }],
    })) as unknown as PeerRequest;
    const models = await loadPeerModels(request, selection);
    expect(models.map((model) => model.slug)).toEqual(["m1"]);
    expect(request).toHaveBeenCalledWith(WS_METHODS.providerListModels, {
      provider: "claudeAgent",
      instanceId: "claudeAgent",
      refresh: "if-stale",
    });
  });
});

describe("project suggestion inputs", () => {
  const catalog: ProjectCatalog = {
    ...emptyCatalog(),
    checkouts: [
      checkout(LOCAL, "local-1", ["git@github.com:acme/app.git"]),
      checkout(PEER, "p1", ["https://github.com/acme/app"]),
      checkout(PEER, "p2", ["https://github.com/acme/other"]),
      checkout(PEER, "gone", ["https://github.com/acme/app"], true),
    ],
  };

  it("uses only what the catalog observed for that computer", () => {
    const candidates = peerProjectCandidates(catalog, PEER, [
      project("p1"),
      project("p2"),
      project("p3"),
      project("gone"),
    ]);
    expect(candidates.map((item) => [item.projectId, item.repositoryUrls])).toEqual([
      ["p1", ["https://github.com/acme/app"]],
      ["p2", ["https://github.com/acme/other"]],
      ["p3", []],
      ["gone", []],
    ]);
  });

  it("suggests the remote project with the same repository, never silently", () => {
    const suggestion = suggestRemoteProject({
      sourceRepositoryUrls: localProjectRepositoryUrls(catalog, LOCAL, "local-1"),
      remoteSupportsRepositoryIdentity: true,
      candidates: peerProjectCandidates(catalog, PEER, [project("p1"), project("p2")]),
    });
    expect(suggestion).toMatchObject({
      kind: "suggested",
      candidate: { projectId: "p1" },
      requiresConfirmation: true,
    });
  });

  it("has no source identity without a focused local project", () => {
    expect(localProjectRepositoryUrls(catalog, LOCAL, null)).toEqual([]);
    expect(localProjectRepositoryUrls(catalog, null, "local-1")).toEqual([]);
  });

  it("keeps chats and other non-project entries out of the picker", () => {
    expect(
      selectPeerProjects({ projects: [project("a"), project("b", { kind: "chat" })] }),
    ).toHaveLength(1);
  });
});
