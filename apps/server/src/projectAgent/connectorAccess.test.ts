import { ProjectId, ThreadId, type OrchestrationThreadShell } from "@synara/contracts";
import { Effect, Option } from "effect";
import { describe, expect, it } from "vitest";

import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { projectAgentConnectorIds } from "./connectorAccess.ts";

const threadId = ThreadId.makeUnsafe("thread");
const parentId = ThreadId.makeUnsafe("parent");
const projectId = ProjectId.makeUnsafe("bot");
const userProjectId = ProjectId.makeUnsafe("project");
const unmanaged = {
  resolvePrincipalForThread: (id: ThreadId) =>
    Effect.succeed({ kind: "unmanaged" as const, threadId: id, projectId }),
};

function snapshotFor(
  threads: ReadonlyArray<Partial<OrchestrationThreadShell>>,
  hostKind: "project" | "group" | "studio" | null = "project",
): Pick<ProjectionSnapshotQueryShape, "getThreadShellById" | "getProjectShellById"> {
  return {
    getThreadShellById: (id: ThreadId) =>
      Effect.succeed(Option.fromNullishOr(threads.find((thread) => thread.id === id))),
    getProjectShellById: (id: ProjectId) =>
      Effect.succeed(
        hostKind === null
          ? Option.none()
          : Option.some({ id, kind: id === userProjectId ? "project" : hostKind }),
      ),
  } as unknown as Pick<ProjectionSnapshotQueryShape, "getThreadShellById" | "getProjectShellById">;
}

describe("projectAgentConnectorIds", () => {
  it("inherits a parent bot's restrictions and denies a worker whose parent is missing", async () => {
    const service = {
      resolvePrincipalForThread: (id: ThreadId) =>
        id === parentId
          ? Effect.succeed({ kind: "coordinator" as const, threadId: id, projectId })
          : unmanaged.resolvePrincipalForThread(id),
    };
    const repository = {
      getConfig: () => Effect.succeed(Option.some({ connectorIds: ["gmail"] })),
    };
    const snapshot = snapshotFor([
      { id: threadId, projectId: userProjectId, parentThreadId: parentId },
    ]);
    expect(
      await Effect.runPromise(
        projectAgentConnectorIds(threadId, service, repository as never, snapshot),
      ),
    ).toEqual(["gmail"]);
    expect(
      await Effect.runPromise(
        projectAgentConnectorIds(threadId, unmanaged, repository as never, snapshot),
      ),
    ).toEqual([]);
  });

  it.each(["group", "studio", null] as const)(
    "denies orphaned workers when their coordinator shell survives in %s",
    async (hostKind) => {
      const repository = { getConfig: () => Effect.succeed(Option.none()) };
      const snapshot = snapshotFor(
        [
          {
            id: threadId,
            projectId: userProjectId,
            creationSource: "synara_mcp",
            sourceThreadId: parentId,
          },
          { id: parentId, projectId },
        ],
        hostKind,
      );
      expect(
        await Effect.runPromise(
          projectAgentConnectorIds(threadId, unmanaged, repository, snapshot),
        ),
      ).toEqual([]);
    },
  );

  it("keeps normal user threads and their delegated descendants unrestricted", async () => {
    const repository = { getConfig: () => Effect.succeed(Option.none()) };
    const snapshot = snapshotFor([
      {
        id: threadId,
        projectId: userProjectId,
        creationSource: "synara_mcp",
        sourceThreadId: parentId,
      },
      { id: parentId, projectId: userProjectId },
    ]);
    expect(
      await Effect.runPromise(projectAgentConnectorIds(threadId, unmanaged, repository, snapshot)),
    ).toBeNull();
    expect(
      await Effect.runPromise(projectAgentConnectorIds(parentId, unmanaged, repository, snapshot)),
    ).toBeNull();
  });

  it.each(["coordinator", "worker", "group-member"] as const)(
    "uses the persisted bot policy for %s",
    async (kind) => {
      const service = {
        resolvePrincipalForThread: () =>
          Effect.succeed({ kind, threadId, projectId, taskId: null }),
      };
      const repository = {
        getConfig: () => Effect.succeed(Option.some({ connectorIds: ["gmail"] })),
      };
      expect(
        await Effect.runPromise(projectAgentConnectorIds(threadId, service, repository as never)),
      ).toEqual(["gmail"]);
    },
  );

  it("keeps ordinary threads unrestricted without a snapshot and denies a missing bot config", async () => {
    const repository = { getConfig: () => Effect.succeed(Option.none()) };
    expect(
      await Effect.runPromise(projectAgentConnectorIds(threadId, unmanaged, repository)),
    ).toBeNull();
    const service = {
      resolvePrincipalForThread: () =>
        Effect.succeed({ kind: "coordinator" as const, threadId, projectId }),
    };
    expect(
      await Effect.runPromise(projectAgentConnectorIds(threadId, service, repository)),
    ).toEqual([]);
  });

  it("denies cyclic ancestry instead of falling back to unrestricted connectors", async () => {
    const repository = { getConfig: () => Effect.succeed(Option.none()) };
    const snapshot = snapshotFor([
      { id: threadId, projectId: userProjectId, parentThreadId: threadId },
    ]);
    expect(
      await Effect.runPromise(projectAgentConnectorIds(threadId, unmanaged, repository, snapshot)),
    ).toEqual([]);
  });
});
