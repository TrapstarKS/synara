import type { SecretRequest, SecretRequestStreamEvent } from "@synara/contracts";
import { create } from "zustand";

// Pending secret requests (#144), fed by the owner-only `secretRequest.subscribe`
// stream. In memory only: never persisted. Requests carry no value; the value the
// owner types lives in the card's local state until it is sent.

interface SecretRequestStore {
  pendingById: Record<string, SecretRequest>;
  applyEvent: (event: SecretRequestStreamEvent) => void;
  remove: (id: string) => void;
  clear: () => void;
}

export const useSecretRequestStore = create<SecretRequestStore>()((set) => ({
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
