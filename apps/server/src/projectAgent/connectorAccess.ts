import type { ThreadId } from "@synara/contracts";
import { isGroupContainerKind } from "@synara/shared/projectContainers";
import { Effect, Option } from "effect";

import type { ProjectAgentRepositoryShape } from "../persistence/Services/ProjectAgentRepository.ts";
import type { ProjectAgentServiceShape } from "./Services/ProjectAgentService.ts";
import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";

/** Recheck persisted grants on each request so revocation also reaches running sessions. */
export function projectAgentConnectorIds(
  threadId: ThreadId,
  service: Pick<ProjectAgentServiceShape, "resolvePrincipalForThread">,
  repository: Pick<ProjectAgentRepositoryShape, "getConfig">,
  snapshot?: Pick<ProjectionSnapshotQueryShape, "getThreadShellById" | "getProjectShellById">,
) {
  return Effect.gen(function* () {
    const seen = new Set<ThreadId>();
    let current = threadId;
    for (let depth = 0; depth < 16; depth++) {
      if (seen.has(current)) return [];
      seen.add(current);
      const principal = yield* service.resolvePrincipalForThread(current);
      if (principal.kind !== "user" && principal.kind !== "unmanaged") {
        const config = yield* repository.getConfig(principal.projectId);
        return Option.isSome(config) ? (config.value.connectorIds ?? null) : [];
      }
      if (!snapshot) return null;
      const shell = yield* snapshot.getThreadShellById(current);
      if (Option.isNone(shell)) return [];
      const project = yield* snapshot.getProjectShellById(shell.value.projectId);
      // Bot removal can leave a coordinator shell after its config and worker rows are gone.
      if (Option.isNone(project) || isGroupContainerKind(project.value.kind)) return [];
      const parent =
        shell.value.parentThreadId ??
        shell.value.sourceThreadId ??
        shell.value.sidechatSourceThreadId ??
        shell.value.forkSourceThreadId;
      // An orphaned managed worker must not regain all connectors when its bot is removed.
      if (shell.value.creationSource === "synara_mcp" && !parent) return [];
      if (!parent) return null;
      current = parent;
    }
    return [];
  });
}
