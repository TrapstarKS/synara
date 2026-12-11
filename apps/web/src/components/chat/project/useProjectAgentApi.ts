// FILE: useProjectAgentApi.ts
// Purpose: The Hub API of the environment the surrounding chat belongs to. Inside a paired
//          computer's chat it is that computer's relay (reads only succeed there); elsewhere it
//          is this window's own NativeApi. Returned as a stable reader so callbacks and effects
//          keep their dependencies.
// Layer: Chat hooks

import { useCallback, useLayoutEffect, useRef } from "react";

import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import {
  readEnvironmentProjectAgentApi,
  type ProjectAgentApi,
} from "~/lib/peers/peerProjectAgentApi";

/** The `readNativeApi()` shape the Hub hooks use: just its `projectAgent` slice. */
export interface ProjectAgentApiHandle {
  readonly projectAgent: ProjectAgentApi;
}

/** True when the surrounding chat runs on a paired computer, whose Hubs this window only reads. */
export function useIsPeerHubEnvironment(): boolean {
  return useEnvironmentApi().kind === "peer";
}

export function useProjectAgentApiReader(): () => ProjectAgentApiHandle | undefined {
  const environmentApi = useEnvironmentApi();
  const environmentRef = useRef(environmentApi);
  useLayoutEffect(() => {
    environmentRef.current = environmentApi;
  });
  return useCallback(() => {
    const projectAgent = readEnvironmentProjectAgentApi(environmentRef.current);
    return projectAgent ? { projectAgent } : undefined;
  }, []);
}
