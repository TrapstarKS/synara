import { ProjectAgentSummary, ProjectId, ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import type { Project, SidebarThreadSummary } from "../../types";
import { derivePeerHubMembership } from "./peerHubs";

const REPO = ProjectId.makeUnsafe("repo");
const HUB = ProjectId.makeUnsafe("hub");
const COORDINATOR = ThreadId.makeUnsafe("coordinator");

function project(id: ProjectId, kind: Project["kind"]): Pick<Project, "id" | "kind"> {
  return { id, kind };
}

function thread(
  id: string,
  projectId: ProjectId = REPO,
  extra: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId,
    title: id,
    modelSelection: { provider: "codex", model: "gpt-5" },
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    session: null,
    createdAt: "2026-12-01T09:00:00.000Z",
    latestTurn: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    hasLiveTailWork: false,
    pendingBackgroundWorkCount: 0,
    ...extra,
  } satisfies SidebarThreadSummary;
}

function summary(extra: Partial<ProjectAgentSummary> = {}): ProjectAgentSummary {
  return {
    projectId: HUB,
    configured: true,
    coordinatorName: "Coordinator",
    coordinatorThreadId: COORDINATOR,
    coordinatorIcon: null,
    coordinatorColor: null,
    coordinatorStatus: "idle",
    revision: 1,
    pausedAt: null,
    archivedAt: null,
    linkedProjectIds: [],
    hasGoal: false,
    ...extra,
  } as ProjectAgentSummary;
}

const projects = [project(REPO, "project"), project(HUB, "group")];

describe("derivePeerHubMembership", () => {
  it("claims the members listed by the summaries and the coordinator", () => {
    const membership = derivePeerHubMembership({
      projects,
      threads: [thread("coordinator", HUB), thread("worker-1"), thread("chat-1")],
      summaries: [summary({ memberThreadIds: [ThreadId.makeUnsafe("worker-1")] })],
    });
    expect([...membership.hubThreadIds].toSorted()).toEqual(["coordinator", "worker-1"]);
    expect(membership.coordinatorThreadIds.has("coordinator")).toBe(true);
    expect(membership.memberThreadIdsByProjectId.get(HUB)).toEqual(["worker-1"]);
  });

  it("recognizes workers by the coordinator that created them before the summaries load", () => {
    const membership = derivePeerHubMembership({
      projects,
      threads: [
        thread("coordinator", HUB),
        thread("worker-1", REPO, { creationSource: "synara_mcp", sourceThreadId: COORDINATOR }),
        // Created by an ordinary chat through MCP: an agent-created child, not a Hub worker.
        thread("chat-child", REPO, {
          creationSource: "synara_mcp",
          sourceThreadId: ThreadId.makeUnsafe("chat-1"),
        }),
        thread("chat-1"),
      ],
      summaries: undefined,
    });
    expect(membership.hubThreadIds.has(ThreadId.makeUnsafe("worker-1"))).toBe(true);
    expect(membership.hubThreadIds.has(ThreadId.makeUnsafe("chat-child"))).toBe(false);
    expect(membership.hubThreadIds.has(ThreadId.makeUnsafe("chat-1"))).toBe(false);
    // Until the summaries name the coordinator, the container's own threads list with the workers.
    expect(membership.memberThreadIdsByProjectId.get(HUB)).toEqual(["coordinator", "worker-1"]);
  });

  it("claims what a worker created, however deep, but not unrelated chats", () => {
    const membership = derivePeerHubMembership({
      projects,
      threads: [
        thread("coordinator", HUB),
        thread("worker-1", REPO, { creationSource: "synara_mcp", sourceThreadId: COORDINATOR }),
        thread("sub-1", REPO, { parentThreadId: ThreadId.makeUnsafe("worker-1") }),
        thread("grandchild", REPO, {
          creationSource: "synara_mcp",
          sourceThreadId: ThreadId.makeUnsafe("sub-1"),
        }),
        thread("chat-1"),
      ],
      summaries: [summary()],
    });
    expect([...membership.hubThreadIds].toSorted()).toEqual([
      "coordinator",
      "grandchild",
      "sub-1",
      "worker-1",
    ]);
  });

  it("claims threads that live in the Hub's own container", () => {
    const membership = derivePeerHubMembership({
      projects,
      threads: [thread("hub-chat", HUB), thread("chat-1")],
      summaries: [summary({ configured: false, coordinatorThreadId: null })],
    });
    expect([...membership.hubThreadIds]).toEqual(["hub-chat"]);
  });

  it("is empty for a peer without Hubs", () => {
    const membership = derivePeerHubMembership({
      projects: [project(REPO, "project")],
      threads: [thread("chat-1"), thread("chat-2")],
      summaries: [],
    });
    expect(membership.hubThreadIds.size).toBe(0);
    expect(membership.memberThreadIdsByProjectId.size).toBe(0);
  });
});
