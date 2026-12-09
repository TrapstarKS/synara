import { EnvironmentId, ProjectId, ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { groupActivityThreadsByComputer } from "../../components/SidebarActivityView.logic";
import { EMPTY_ENVIRONMENT_STATE, type EnvironmentState } from "../../storeState";
import type { Project, SidebarThreadSummary } from "../../types";
import type { PeerEnvironment } from "./environmentRegistry";
import { PEER_CONNECTION_STATES } from "./peerConnectionState";
import {
  parsePeerThreadRoutePath,
  peerActivityRows,
  peerConnectionStateTone,
  peerScopedThreadId,
  peerThreadRoutePath,
} from "./peerSidebar";

const PEER_A = EnvironmentId.makeUnsafe("env-peer-a");
const PEER_B = EnvironmentId.makeUnsafe("env-peer-b");
const PROJECT = ProjectId.makeUnsafe("project-1");

function peer(environmentId: EnvironmentId, name: string): PeerEnvironment {
  return {
    ref: { environmentId },
    peerId: `peer-${environmentId}`,
    name,
    os: null,
    route: "tailnet",
    state: "online",
    lastSeenAt: null,
  };
}

function project(id: ProjectId, kind: Project["kind"] = "project"): Project {
  return {
    id,
    kind,
    name: `Project ${id}`,
    remoteName: `Project ${id}`,
    folderName: id,
    localName: null,
    cwd: `/work/${id}`,
    defaultModelSelection: null,
    expanded: true,
    scripts: [],
  };
}

function thread(
  id: string,
  extra: Partial<SidebarThreadSummary> = {},
  projectId: ProjectId = PROJECT,
): SidebarThreadSummary {
  return {
    id: ThreadId.makeUnsafe(id),
    projectId,
    title: `Thread ${id}`,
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

function partition(projects: Project[], threads: SidebarThreadSummary[]): EnvironmentState {
  return {
    ...EMPTY_ENVIRONMENT_STATE,
    projects,
    sidebarThreadSummaryById: Object.fromEntries(threads.map((entry) => [entry.id, entry])),
  };
}

describe("peerActivityRows", () => {
  it("shows two fake peers as computer groups with their own threads, local first", () => {
    // Both peers use the same thread and project ids; scoping keeps them apart.
    const rows = peerActivityRows({
      peers: [peer(PEER_B, "Studio"), peer(PEER_A, "Laptop")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition([project(PROJECT)], [thread("t-1"), thread("t-2")]),
        [PEER_B]: partition([project(PROJECT)], [thread("t-1")]),
      },
    });
    const local = thread("local-1");
    const groups = groupActivityThreadsByComputer(
      [local, ...rows.threads],
      (entry) => rows.peerById.get(entry.id)?.hostName ?? null,
      (entry) => rows.peerById.get(entry.id)?.environmentId,
    );

    expect(
      groups.map((group) => [
        group.hostName,
        group.threads.map((entry) => {
          const ref = rows.peerById.get(entry.id);
          return ref ? `${ref.environmentId}/${ref.threadId}` : entry.id;
        }),
      ]),
    ).toEqual([
      [null, ["local-1"]],
      ["Laptop", [`${PEER_A}/t-1`, `${PEER_A}/t-2`]],
      ["Studio", [`${PEER_B}/t-1`]],
    ]);
    expect(rows.threads.every((entry) => rows.projectById.has(entry.projectId))).toBe(true);
  });

  it("keeps two peers with the same name in separate groups", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Mac"), peer(PEER_B, "Mac")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition([project(PROJECT)], [thread("t-1")]),
        [PEER_B]: partition([project(PROJECT)], [thread("t-1")]),
      },
    });
    const groups = groupActivityThreadsByComputer(
      rows.threads,
      (entry) => rows.peerById.get(entry.id)?.hostName ?? null,
      (entry) => rows.peerById.get(entry.id)?.environmentId,
    );
    expect(groups.map((group) => [group.hostName, group.threads.length])).toEqual([
      ["Mac", 1],
      ["Mac", 1],
    ]);
  });

  it("drops archived threads, Hub containers, orphans and peers without a partition", () => {
    const hub = ProjectId.makeUnsafe("hub-1");
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Laptop"), peer(PEER_B, "Studio")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition(
          [project(PROJECT), project(hub, "group")],
          [
            thread("live"),
            thread("archived", { archivedAt: "2026-12-02T00:00:00.000Z" }),
            thread("hub-chat", {}, hub),
            thread("orphan", {}, ProjectId.makeUnsafe("missing")),
          ],
        ),
      },
    });
    expect([...rows.peerById.values()].map((ref) => ref.threadId)).toEqual(["live"]);
    expect(rows.projectById.size).toBe(1);
  });

  it("scopes parent and source thread ids to the same peer", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Laptop")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition(
          [project(PROJECT)],
          [
            thread("child", {
              parentThreadId: ThreadId.makeUnsafe("parent"),
              sourceThreadId: ThreadId.makeUnsafe("parent"),
            }),
          ],
        ),
      },
    });
    expect(rows.threads[0]?.parentThreadId).toBe(peerScopedThreadId(PEER_A, "parent"));
    expect(rows.threads[0]?.sourceThreadId).toBe(peerScopedThreadId(PEER_A, "parent"));
  });

  it("ignores partitions of peers that left the registry", () => {
    const rows = peerActivityRows({
      peers: [],
      peerStateByEnvironmentId: { [PEER_A]: partition([project(PROJECT)], [thread("t-1")]) },
    });
    expect(rows.threads).toEqual([]);
  });
});

describe("peer thread route path", () => {
  it("round-trips the environment and thread ids", () => {
    const path = peerThreadRoutePath(
      EnvironmentId.makeUnsafe("env/odd id"),
      ThreadId.makeUnsafe("t 1"),
    );
    expect(path).toBe("/computers/env%2Fodd%20id/t%201");
    expect(parsePeerThreadRoutePath(path)).toEqual({
      environmentId: "env/odd id",
      threadId: "t 1",
    });
  });

  it("returns null for other routes", () => {
    expect(parsePeerThreadRoutePath("/t-1")).toBeNull();
    expect(parsePeerThreadRoutePath("/computers/env-a")).toBeNull();
    expect(parsePeerThreadRoutePath("/computers/%E0%A4%A/t")).toBeNull();
  });
});

describe("peerConnectionStateTone", () => {
  it("shows nothing while online and a tone for every other state", () => {
    expect(peerConnectionStateTone("online")).toBeNull();
    for (const state of PEER_CONNECTION_STATES.filter((state) => state !== "online")) {
      expect(peerConnectionStateTone(state)).not.toBeNull();
    }
    expect(peerConnectionStateTone("reconnecting")?.pulse).toBe(true);
    expect(peerConnectionStateTone("offline")?.pulse).toBe(false);
    expect(peerConnectionStateTone("unauthorized")?.colorClass).toContain("text-red-600");
  });
});
