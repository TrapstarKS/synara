// FILE: _chat.computers.$environmentId.$threadId.tsx
// Purpose: Addresses a thread by (environmentId, threadId) so a peer computer's thread opens and
//          reloads in this window. The local environment redirects to the plain thread route;
//          an environment that never shows up falls back to local, without error.
// Layer: Route container
// Depends on: the environment registry (peers) and the chat route restore policy.

import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import {
  EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS,
  markRouteEnvironmentUnavailable,
  resolveComputerThreadRouteTarget,
} from "../chatRouteRestore";
import { SplashScreen } from "../components/SplashScreen";
import { readLocalEnvironmentId, useEnvironmentRegistry } from "../lib/peers/environmentRegistry";

function ComputerThreadRouteView() {
  const { environmentId, threadId } = Route.useParams();
  const navigate = useNavigate();
  const peers = useEnvironmentRegistry((state) => state.peers);
  const registeredLocalEnvironmentId = useEnvironmentRegistry(
    (state) => state.local?.environmentId ?? null,
  );
  const peerEnvironmentIds = useMemo(
    () => new Set<string>(peers.map((peer) => peer.ref.environmentId)),
    [peers],
  );
  // The peer list loads after the window starts, so an unknown environment gets the same grace
  // delay as an empty startup snapshot before it counts as absent.
  // Keyed by environment so a param change restarts the delay without a reset write.
  const [elapsedEnvironmentId, setElapsedEnvironmentId] = useState<string | null>(null);
  useEffect(() => {
    const timeoutId = window.setTimeout(
      () => setElapsedEnvironmentId(environmentId),
      EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS,
    );
    return () => window.clearTimeout(timeoutId);
  }, [environmentId]);
  const fallbackDelayElapsed = elapsedEnvironmentId === environmentId;

  const target = resolveComputerThreadRouteTarget({
    environmentId,
    localEnvironmentId: registeredLocalEnvironmentId ?? readLocalEnvironmentId(),
    peerEnvironmentIds,
    fallbackDelayElapsed,
  });

  useEffect(() => {
    if (target === "local-thread") {
      void navigate({ to: "/$threadId", params: { threadId }, replace: true });
      return;
    }
    if (target === "fallback-local") {
      // Keeps "/" from restoring this route again while the peer stays absent.
      markRouteEnvironmentUnavailable(environmentId);
      void navigate({ to: "/", replace: true });
    }
  }, [environmentId, navigate, target, threadId]);

  // The peer's chat surface mounts here once the environment API provider exists (DEV-47).
  return <SplashScreen />;
}

export const Route = createFileRoute("/_chat/computers/$environmentId/$threadId")({
  component: ComputerThreadRouteView,
});
