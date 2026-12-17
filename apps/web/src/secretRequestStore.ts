import { WS_CHANNELS, type SecretRequest, type SecretRequestStreamEvent } from "@synara/contracts";
import { useEffect, useMemo } from "react";
import type { EnvironmentApi } from "./lib/peers/environmentApi";
import { create } from "zustand";

// Only request metadata lives here, in memory and scoped to one computer.

interface SecretRequestStore {
  pendingById: Record<string, SecretRequest>;
  applyEvent: (event: SecretRequestStreamEvent) => void;
  remove: (id: string) => void;
  clear: () => void;
}

const createRequestStore = () =>
  create<SecretRequestStore>()((set) => ({
    pendingById: {},
    applyEvent: (event) =>
      set((current) => {
        if (event.type === "snapshot") {
          return {
            pendingById: Object.fromEntries(
              event.requests
                .filter((request) => request.status === "pending")
                .map((request) => [request.id, request]),
            ),
          };
        }
        const { request } = event;
        if (request.status === "pending") {
          return { pendingById: { ...current.pendingById, [request.id]: request } };
        }
        if (!(request.id in current.pendingById)) return current;
        const { [request.id]: _finished, ...rest } = current.pendingById;
        return { pendingById: rest };
      }),
    remove: (id) =>
      set((current) => {
        if (!(id in current.pendingById)) return current;
        const { [id]: _removed, ...rest } = current.pendingById;
        return { pendingById: rest };
      }),
    clear: () => set({ pendingById: {} }),
  }));

export const useSecretRequestStore = createRequestStore();

// Share a single subscription across panes. A push is a delta, so replaying
// just the latest push for a second pane would lose the initial snapshot.
const peerStores = new WeakMap<EnvironmentApi, ReturnType<typeof createRequestStore>>();

function storeFor(peer: EnvironmentApi) {
  let store = peerStores.get(peer);
  if (!store) {
    store = createRequestStore();
    peerStores.set(peer, store);
  }
  return store;
}

const subscriptions = new WeakMap<EnvironmentApi, { count: number; stop: () => void }>();

export function useEnvironmentSecretRequests(peer?: EnvironmentApi) {
  const store = useMemo(() => (peer ? storeFor(peer) : useSecretRequestStore), [peer]);
  useEffect(() => {
    if (!peer) return;
    let lease = subscriptions.get(peer);
    if (!lease) {
      let active = true;
      let ready = false;
      const clear = () => {
        ready = false;
        store.getState().clear();
      };
      const removeState = peer.onStateChange((state) => {
        if (state !== "open") clear();
      });
      const unsubscribe = peer.subscribe(WS_CHANNELS.secretRequestEvent, ({ data }) => {
        if (!active) return;
        if (data.type === "snapshot") ready = true;
        if (ready) store.getState().applyEvent(data);
      });
      lease = {
        count: 0,
        stop: () => {
          active = false;
          unsubscribe();
          removeState();
          clear();
        },
      };
      subscriptions.set(peer, lease);
    }
    lease.count++;
    return () => {
      if (--lease.count > 0) return;
      subscriptions.delete(peer);
      lease.stop();
    };
  }, [peer, store]);
  return store;
}
