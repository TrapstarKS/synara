import { EnvironmentId, ProjectAgentSummary, ProjectId, ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { groupActivityThreadsByComputer } from "../../components/SidebarActivityView.logic";
import { EMPTY_ENVIRONMENT_STATE, type EnvironmentState } from "../../storeState";
import type { Project, SidebarThreadSummary } from "../../types";
import type { PeerEnvironment } from "./environmentRegistry";
import { PEER_CONNECTION_STATES } from "./peerConnectionState";
import {
  isPeerHubThreadRoute,
  pruneThreadStatusDismissals,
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
    expect(rows.threads.map((entry) => rows.peerById.get(entry.id)?.threadId)).toEqual(["live"]);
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

describe("peerActivityRows with Hubs", () => {
  const HUB = ProjectId.makeUnsafe("hub-1");
  const COORDINATOR = ThreadId.makeUnsafe("coordinator");

  function hubSummary(extra: Partial<ProjectAgentSummary> = {}): ProjectAgentSummary {
    return {
      projectId: HUB,
      configured: true,
      coordinatorName: "Hub coordinator",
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

  function hubPartition(): EnvironmentState {
    return partition(
      [project(PROJECT), project(HUB, "group")],
      [
        thread("coordinator", {}, HUB),
        // Hub workers run in an ordinary repository project.
        thread("worker-1", { creationSource: "synara_mcp", sourceThreadId: COORDINATOR }),
        thread("worker-2"),
        thread("sub-1", { parentThreadId: ThreadId.makeUnsafe("worker-1") }),
        thread("chat-1"),
      ],
    );
  }

  it("keeps Hub workers, coordinators and their subagents out of the Activity rows", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: { [PEER_A]: hubPartition() },
      summariesByEnvironmentId: new Map([
        [PEER_A, [hubSummary({ memberThreadIds: [ThreadId.makeUnsafe("worker-2")] })]],
      ]),
    });
    expect(rows.threads.map((entry) => rows.peerById.get(entry.id)?.threadId)).toEqual(["chat-1"]);
  });

  it("hides provenance workers before the summaries load, and no ordinary chat", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: { [PEER_A]: hubPartition() },
    });
    expect(rows.threads.map((entry) => rows.peerById.get(entry.id)?.threadId).toSorted()).toEqual([
      "chat-1",
      "worker-2",
    ]);
  });

  it("lists each Hub with its coordinator and members under the owner's scoped ids", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: { [PEER_A]: hubPartition() },
      summariesByEnvironmentId: new Map([
        [PEER_A, [hubSummary({ memberThreadIds: [ThreadId.makeUnsafe("worker-2")] })]],
      ]),
    });
    expect(rows.hubs).toHaveLength(1);
    const [hub] = rows.hubs;
    expect(hub?.hostName).toBe("Mac");
    expect(hub?.coordinatorThread?.id).toBe(peerScopedThreadId(PEER_A, "coordinator"));
    // Subagents are listed through their parent, not as Hub rows.
    expect(
      hub?.memberThreads.map((entry) => rows.peerById.get(entry.id)?.threadId).toSorted(),
    ).toEqual(["worker-1", "worker-2"]);
    expect(
      hub?.statusThreads.map((entry) => rows.peerById.get(entry.id)?.threadId).toSorted(),
    ).toEqual(["coordinator", "sub-1", "worker-1", "worker-2"]);
    expect(rows.hubThreadIds.has(peerScopedThreadId(PEER_A, "worker-1"))).toBe(true);
    expect(rows.hubThreadIds.has(peerScopedThreadId(PEER_A, "chat-1"))).toBe(false);
  });

  it("skips archived Hubs and Hubs that were never set up", () => {
    const archived = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: { [PEER_A]: hubPartition() },
      summariesByEnvironmentId: new Map([
        [PEER_A, [hubSummary({ archivedAt: "2026-12-02T00:00:00.000Z" })]],
      ]),
    });
    expect(archived.hubs).toEqual([]);
    const empty = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition([project(PROJECT), project(HUB, "group")], [thread("chat-1")]),
      },
      summariesByEnvironmentId: new Map([
        [PEER_A, [hubSummary({ configured: false, coordinatorThreadId: null })]],
      ]),
    });
    expect(empty.hubs).toEqual([]);
  });

  it("rolls working subagents up to their parent like the local list", () => {
    const rows = peerActivityRows({
      peers: [peer(PEER_A, "Mac")],
      peerStateByEnvironmentId: {
        [PEER_A]: partition(
          [project(PROJECT)],
          [
            thread("parent", {
              session: { provider: "codex", status: "running", orchestrationStatus: "running" },
              latestTurn: {
                turnId: "turn-1",
                state: "running",
                requestedAt: "2026-12-01T09:00:00.000Z",
                startedAt: "2026-12-01T09:00:01.000Z",
                completedAt: null,
                assistantMessageId: null,
              },
            } as unknown as Partial<SidebarThreadSummary>),
            thread("sub", {
              parentThreadId: ThreadId.makeUnsafe("parent"),
              session: { provider: "codex", status: "running", orchestrationStatus: "running" },
              latestTurn: {
                turnId: "turn-2",
                state: "running",
                requestedAt: "2026-12-01T09:00:00.000Z",
                startedAt: "2026-12-01T09:00:01.000Z",
                completedAt: null,
                assistantMessageId: null,
              },
            } as unknown as Partial<SidebarThreadSummary>),
          ],
        ),
      },
    });
    const parent = rows.threads.find((entry) => rows.peerById.get(entry.id)?.threadId === "parent");
    expect(parent?.hasWorkingSubagents).toBe(true);
  });
});

describe("isPeerHubThreadRoute", () => {
  const HUB = ProjectId.makeUnsafe("hub-1");
  const COORDINATOR = ThreadId.makeUnsafe("coordinator");
  const state = partition(
    [project(PROJECT), project(HUB, "group")],
    [
      thread("coordinator", {}, HUB),
      thread("worker-1", { creationSource: "synara_mcp", sourceThreadId: COORDINATOR }),
      thread("chat-1"),
    ],
  );
  const summary = {
    projectId: HUB,
    configured: true,
    coordinatorName: "Hub coordinator",
    coordinatorThreadId: COORDINATOR,
    coordinatorStatus: "idle",
    revision: 1,
    memberThreadIds: [ThreadId.makeUnsafe("worker-1")],
  } as unknown as ProjectAgentSummary;
  const route = (threadId: string) => peerThreadRoutePath(PEER_A, ThreadId.makeUnsafe(threadId));

  it("keeps the Hubs surface for a Hub's coordinator and members, before and after summaries load", () => {
    for (const summariesByEnvironmentId of [undefined, new Map([[PEER_A, [summary]]])]) {
      for (const threadId of ["coordinator", "worker-1"]) {
        expect(
          isPeerHubThreadRoute({
            pathname: route(threadId),
            peerStateByEnvironmentId: { [PEER_A]: state },
            summariesByEnvironmentId,
          }),
          threadId,
        ).toBe(true);
      }
    }
  });

  it("leaves ordinary chats, other routes and unknown computers on the Home surface", () => {
    const input = { peerStateByEnvironmentId: { [PEER_A]: state } };
    expect(isPeerHubThreadRoute({ ...input, pathname: route("chat-1") })).toBe(false);
    expect(isPeerHubThreadRoute({ ...input, pathname: "/hubs" })).toBe(false);
    expect(isPeerHubThreadRoute({ ...input, pathname: "/coordinator" })).toBe(false);
    expect(
      isPeerHubThreadRoute({
        pathname: peerThreadRoutePath(PEER_B, COORDINATOR),
        peerStateByEnvironmentId: { [PEER_A]: state },
      }),
    ).toBe(false);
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

describe("pruneThreadStatusDismissals", () => {
  const peerA = peerScopedThreadId(PEER_A, "same-id");
  const peerB = peerScopedThreadId(PEER_B, "same-id");
  const cleared = {
    "same-id": "Error:local:boom",
    [peerA]: "Error:peer-a:boom",
    [peerB]: "Error:peer-b:boom",
  };

  it("retains all clears during startup, then prunes only missing local threads", () => {
    const start = { ...EMPTY_ENVIRONMENT_STATE, peerStateByEnvironmentId: undefined };
    expect(pruneThreadStatusDismissals(cleared, start)).toBe(cleared);
    expect(pruneThreadStatusDismissals(cleared, { ...start, threadsHydrated: true })).toEqual({
      [peerA]: cleared[peerA],
      [peerB]: cleared[peerB],
    });
  });

  it("waits for each live peer shell and uses its full list even before its rows render", () => {
    const state = {
      threadsHydrated: true,
      sidebarThreadSummaryById: { "same-id": thread("same-id") },
      peerStateByEnvironmentId: {
        [PEER_A]: { ...partition([], [thread("same-id")]), threadsHydrated: true },
        [PEER_B]: partition([], [thread("partial-cache")]),
      },
    };
    expect(pruneThreadStatusDismissals(cleared, state)).toBe(cleared);
    expect(
      pruneThreadStatusDismissals(cleared, {
        ...state,
        peerStateByEnvironmentId: {
          ...state.peerStateByEnvironmentId,
          [PEER_B]: { ...EMPTY_ENVIRONMENT_STATE, threadsHydrated: true },
        },
      }),
    ).toEqual({ "same-id": cleared["same-id"], [peerA]: cleared[peerA] });
  });

  it("ignores malformed peer keys after hydration", () => {
    expect(
      pruneThreadStatusDismissals(
        { "peer:[not json": "Error:gone:boom" },
        {
          threadsHydrated: true,
          sidebarThreadSummaryById: {},
          peerStateByEnvironmentId: undefined,
        },
      ),
    ).toEqual({});
  });
});
