import { WS_CHANNELS, type EnvironmentId } from "@synara/contracts";
import { useEffect, useMemo, useRef, useState } from "react";

import type { WorkspaceSession } from "~/lib/hosts/workspaceSessions";
import { getSharedPeerEnvironmentApi } from "~/lib/peers/environmentApi";
import type { PeerEnvironment } from "~/lib/peers/environmentRegistry";
import type { PeerConnectionState } from "~/lib/peers/peerConnectionState";
import { EMPTY_ENVIRONMENT_STATE, type AppState } from "~/storeState";

import { mateSummaries } from "./mateSummaries";
import { applyMateStreamEvent, EMPTY_MATES_DATA, type MatesData } from "./matesState.logic";
import type { MateComputer } from "./remoteMates.logic";

interface MateComputersInput {
  readonly enabled: boolean;
  readonly sessions: readonly WorkspaceSession[];
  readonly peers: readonly PeerEnvironment[];
  readonly connections: Readonly<Record<string, PeerConnectionState | undefined>>;
  readonly partitions: AppState["peerStateByEnvironmentId"];
}

export function useMateComputers({
  enabled,
  sessions,
  peers,
  connections,
  partitions,
}: MateComputersInput): readonly MateComputer[] {
  const [data, setData] = useState<ReadonlyMap<EnvironmentId, MatesData>>(() => new Map());
  const subscriptions = useRef(new Map<EnvironmentId, () => void>());
  const workspaces = useMemo(
    () =>
      sessions.filter(
        (session) =>
          !session.error && session.summary?.state === "open" && session.summary.mates?.length,
      ),
    [sessions],
  );
  const paired = useMemo(() => {
    if (!enabled) return [];
    const published = new Set(
      workspaces.map((session) => session.host.executionScope.environmentId),
    );
    return peers.filter(
      ({ ref, state }) =>
        state === "online" &&
        connections[ref.environmentId] === "online" &&
        !published.has(ref.environmentId),
    );
  }, [enabled, workspaces, peers, connections]);

  useEffect(() => {
    const active = subscriptions.current;
    return () => {
      for (const stop of active.values()) stop();
      active.clear();
    };
  }, []);

  useEffect(() => {
    const active = subscriptions.current;
    const ids = new Set(paired.map((peer) => peer.ref.environmentId));
    const forget = (id: EnvironmentId) =>
      setData((previous) => {
        if (!previous.has(id)) return previous;
        const next = new Map(previous);
        next.delete(id);
        return next;
      });
    for (const [id, stop] of active) {
      if (ids.has(id)) continue;
      stop();
      active.delete(id);
      forget(id);
    }
    for (const id of ids) {
      if (active.has(id)) continue;
      const api = getSharedPeerEnvironmentApi(id);
      const release = api.retain();
      let live = true;
      // Each stream starts with its own snapshot, including on reconnect.
      const unsubscribe = api.subscribe(
        WS_CHANNELS.matesEvent,
        ({ data: event }) => {
          if (!live) return;
          setData((previous) => {
            const current = previous.get(id);
            if (!current && event.type !== "snapshot") return previous;
            const next = applyMateStreamEvent(current ?? EMPTY_MATES_DATA, event);
            return new Map(previous).set(id, next);
          });
        },
        {
          onAccessError: () => {
            if (live) forget(id);
          },
        },
      );
      active.set(id, () => {
        live = false;
        unsubscribe();
        release();
      });
    }
  }, [paired]);

  return useMemo(() => {
    if (!paired.length) return workspaces;
    const computers: MateComputer[] = [...workspaces];
    for (const peer of paired) {
      const id = peer.ref.environmentId;
      const snapshot = data.get(id);
      if (!snapshot?.mates.length) continue;
      computers.push({
        peerEnvironmentId: id,
        host: { hostId: "peer:" + id, hostName: peer.name },
        summary: { mates: mateSummaries(snapshot, partitions?.[id] ?? EMPTY_ENVIRONMENT_STATE) },
      });
    }
    return computers;
  }, [workspaces, paired, data, partitions]);
}
