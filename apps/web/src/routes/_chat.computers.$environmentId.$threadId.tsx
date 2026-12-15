// FILE: _chat.computers.$environmentId.$threadId.tsx
// Purpose: Addresses a thread by (environmentId, threadId) so a peer computer's thread opens and
//          reloads in this window. The local environment redirects to the plain thread route;
//          an environment that never shows up falls back to local, without error, unless its
//          cached shell is on screen: then it opens read-only as an offline computer.
// Layer: Route container
//          A known peer mounts the regular ChatView inside that peer's API provider, so it reads
//          the peer's store partition while the open thread's stream stays subscribed.
// Depends on: the environment registry (peers), the per-environment API provider and peer
//             subscriptions, and the chat route restore policy.

import { createFileRoute, useLocation, useNavigate } from "@tanstack/react-router";
import { useEffect, useMemo, useState } from "react";

import {
  EMPTY_ROUTE_RESTORE_FALLBACK_DELAY_MS,
  markRouteEnvironmentUnavailable,
  resolveComputerThreadRouteTarget,
} from "../chatRouteRestore";
import { EnvironmentId, ThreadId } from "@synara/contracts";
import ChatView from "../components/ChatView";
import { PeerFileOpenerProvider } from "../components/chat/PeerFilePreviewSheet";
import { SplashScreen } from "../components/SplashScreen";
import { EnvironmentApiProvider } from "../lib/peers/EnvironmentApiProvider";
import { usePeerThreadSubscription } from "../lib/peers/PeerEnvironmentSubscriptions";
import {
  findPeerEnvironment,
  readLocalEnvironmentId,
  useEnvironmentRegistry,
} from "../lib/peers/environmentRegistry";
import { useStore } from "../store";

function ComputerThreadRouteView() {
  const { environmentId, threadId } = Route.useParams();
  const navigate = useNavigate();
  const initialEntry = useLocation({ select: (location) => location.state.synaraInitialEntry });
  const peers = useEnvironmentRegistry((state) => state.peers);
  const registeredLocalEnvironmentId = useEnvironmentRegistry(
    (state) => state.local?.environmentId ?? null,
  );
  const peerEnvironmentIds = useMemo(
    () => new Set<string>(peers.map((peer) => peer.ref.environmentId)),
    [peers],
  );
  const hasCachedPeerState = useStore((state) =>
    Boolean(state.peerStateByEnvironmentId?.[environmentId as EnvironmentId]),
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
    hasCachedPeerState,
  });

  useEffect(() => {
    if (target === "local-thread") {
      void navigate({
        to: "/$threadId",
        params: { threadId },
        replace: true,
        ...(initialEntry ? { state: { synaraInitialEntry: true } } : {}),
      });
      return;
    }
    if (target === "fallback-local") {
      // Keeps "/" from restoring this route again while the peer stays absent.
      markRouteEnvironmentUnavailable(environmentId);
      void navigate({ to: "/", replace: true });
    }
  }, [environmentId, initialEntry, navigate, target, threadId]);

  if (target !== "peer") return <SplashScreen />;
  return (
    <PeerChatSurface
      environmentId={EnvironmentId.makeUnsafe(environmentId)}
      threadId={ThreadId.makeUnsafe(threadId)}
    />
  );
}

/** The peer's thread in the regular chat surface, scoped to that peer's API and store. */
function PeerChatSurface(props: { environmentId: EnvironmentId; threadId: ThreadId }) {
  // An offline computer has no stream to hold; ChatView shows its last state read-only and the
  // subscription starts once the peer list reports it online again.
  const online = useEnvironmentRegistry(
    (registry) => findPeerEnvironment(registry, props.environmentId)?.state === "online",
  );
  usePeerThreadSubscription(online ? props.environmentId : null, props.threadId);
  return (
    <EnvironmentApiProvider environmentId={props.environmentId}>
      {/* File links open in a read-only sheet that reads through the peer, since this route has
          no workspace dock of its own. */}
      <PeerFileOpenerProvider environmentId={props.environmentId} threadId={props.threadId}>
        {/* Keyed so switching computers never carries one chat's view state into another. */}
        <ChatView key={props.environmentId} threadId={props.threadId} />
      </PeerFileOpenerProvider>
    </EnvironmentApiProvider>
  );
}

export const Route = createFileRoute("/_chat/computers/$environmentId/$threadId")({
  component: ComputerThreadRouteView,
});
