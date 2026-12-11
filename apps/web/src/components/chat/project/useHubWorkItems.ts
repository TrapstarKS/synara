import type { HubWorkItem, ProjectId } from "@synara/contracts";
import { useEffect, useState } from "react";

import { useEnvironmentApi } from "~/lib/peers/EnvironmentApiProvider";
import { useProjectAgentApiReader } from "./useProjectAgentApi";
import { mergeHubWorkItems } from "./hubWorkItems";

const EMPTY_WORK_ITEMS: readonly HubWorkItem[] = [];

export function useHubWorkItems(projectId: ProjectId | null) {
  // Work items of a paired computer's Hub come through that computer's relay.
  const readNativeApi = useProjectAgentApiReader();
  const environmentApi = useEnvironmentApi();
  const [state, setState] = useState<{
    projectId: ProjectId | null;
    items: readonly HubWorkItem[];
  }>({ projectId: null, items: EMPTY_WORK_ITEMS });

  useEffect(() => {
    const api = readNativeApi();
    if (!projectId || !api?.projectAgent) return;
    let disposed = false;
    const apply = (items: readonly HubWorkItem[]) => {
      if (disposed) return;
      setState((current) => ({
        projectId,
        items: mergeHubWorkItems(current.projectId === projectId ? current.items : [], items),
      }));
    };
    const unsubscribeEvents = api.projectAgent.onEvent((event) => {
      if (event.type === "snapshot" && event.overview.projectId === projectId) {
        apply(event.overview.hubWorkItems ?? EMPTY_WORK_ITEMS);
      } else if (event.type === "work-item-upserted" && event.projectId === projectId) {
        apply([event.workItem]);
      }
    });
    void api.projectAgent.subscribe({ projectId }).catch(() => undefined);
    void api.projectAgent
      .getOverview({ projectId })
      .then((overview) => {
        apply(overview.hubWorkItems ?? EMPTY_WORK_ITEMS);
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
      unsubscribeEvents();
      void api.projectAgent.unsubscribe({ projectId }).catch(() => undefined);
    };
  }, [environmentApi, projectId, readNativeApi]);

  return state.projectId === projectId ? state.items : EMPTY_WORK_ITEMS;
}
