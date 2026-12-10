import type { OrchestrationThreadShell } from "@synara/contracts";

import { deriveAgentThreadStatus } from "./threadSummary.ts";
import { readBooleanArg, readIsoTimestampArg, readNumberArg, readStringArg } from "./toolInput.ts";

const LIST_THREADS_DEFAULT_LIMIT = 50;
const LIST_THREADS_MAX_LIMIT = 200;

/**
 * The `synara_list_threads` filters and ordering, shared by the local tool and the same tool
 * run on a paired computer so both answer the same question the same way.
 */
export function selectListedThreads<T extends OrchestrationThreadShell>(
  threads: ReadonlyArray<T>,
  args: Record<string, unknown>,
): { readonly matching: T[]; readonly limit: number } {
  const projectId = readStringArg(args, "projectId");
  const parentThreadId = readStringArg(args, "parentThreadId");
  const provider = readStringArg(args, "provider");
  const model = readStringArg(args, "model");
  const status = readStringArg(args, "status");
  const titleContains = readStringArg(args, "titleContains")?.toLocaleLowerCase();
  const creationSource = readStringArg(args, "creationSource");
  const updatedAfter = readIsoTimestampArg(args, "updatedAfter");
  const updatedBefore = readIsoTimestampArg(args, "updatedBefore");
  const includeArchived = readBooleanArg(args, "includeArchived") ?? false;
  const limit = Math.max(
    1,
    Math.min(readNumberArg(args, "limit") ?? LIST_THREADS_DEFAULT_LIMIT, LIST_THREADS_MAX_LIMIT),
  );
  const matching = threads
    .filter((thread) => (projectId ? thread.projectId === projectId : true))
    .filter((thread) => (parentThreadId ? thread.parentThreadId === parentThreadId : true))
    .filter((thread) => (provider ? thread.modelSelection.provider === provider : true))
    .filter((thread) => (model ? thread.modelSelection.model === model : true))
    .filter((thread) => (status ? deriveAgentThreadStatus(thread) === status : true))
    .filter((thread) =>
      titleContains ? thread.title.toLocaleLowerCase().includes(titleContains) : true,
    )
    .filter((thread) =>
      creationSource ? (thread.creationSource ?? null) === creationSource : true,
    )
    .filter((thread) => (updatedAfter ? thread.updatedAt >= updatedAfter : true))
    .filter((thread) => (updatedBefore ? thread.updatedAt <= updatedBefore : true))
    .filter((thread) => (includeArchived ? true : (thread.archivedAt ?? null) === null))
    .toSorted((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1));
  return { matching, limit };
}
