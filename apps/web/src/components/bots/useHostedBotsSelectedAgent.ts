import { getRouteApi } from "@tanstack/react-router";
import { useCallback } from "react";

const botsRoute = getRouteApi("/_chat/bots");

/** The agent selected on the Bots screen lives in the `agent` search param of `/bots`. */
export function useHostedBotsSelectedAgent() {
  const { agent } = botsRoute.useSearch();
  const navigate = botsRoute.useNavigate();
  const select = useCallback(
    (agentId: string | null) =>
      void navigate({ search: agentId ? { agent: agentId } : {}, replace: true }),
    [navigate],
  );
  return [agent ?? null, select] as const;
}
