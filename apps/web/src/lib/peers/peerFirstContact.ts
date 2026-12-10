// FILE: peerFirstContact.ts
// Purpose: Introduces this window to a computer it has never reached. The registry
//          addresses peers by environmentId only, and the companion learns a peer's
//          environmentId only when this computer's server first relays to it: the
//          `/peers/:id/ws` upgrade asks the remote for its descriptor and records it before
//          upgrading (DEV-32). Until then that route also accepts the companion's peer id, so
//          one short-lived relay socket per unbound online peer records the identity. The
//          next `peers.list` carries it, and the peer's shell stream and threads follow.
//          Without this, a newly paired computer never shows its threads on the Devices page.
// Layer: Web peers runtime
// Exports: PeerFirstContact, openDefaultPeerProbe, PeerProbe, OpenPeerProbe and the timings

import { WS_METHODS } from "@synara/contracts";

import { WsTransport } from "../../wsTransport";
import { peerEnvironmentSocketUrl } from "./environmentApi";

/** How long one contact may take, connection included. */
export const PEER_FIRST_CONTACT_TIMEOUT_MS = 20_000;
/** Delay before contacting a still-unbound peer again; doubles after each failure. */
export const PEER_FIRST_CONTACT_RETRY_MS = 30_000;
export const PEER_FIRST_CONTACT_MAX_RETRY_MS = 10 * 60_000;

/** A one-off relay socket to a peer, addressed by its companion id. */
export interface PeerProbe {
  /** Resolves once the remote answered over the relay, so the relay recorded its identity. */
  readonly contact: () => Promise<void>;
  readonly dispose: () => void;
}

export type OpenPeerProbe = (peerId: string) => PeerProbe;

export const openDefaultPeerProbe: OpenPeerProbe = (peerId) => {
  const transport = new WsTransport(peerEnvironmentSocketUrl(peerId));
  return {
    contact: async () => {
      await transport.request(
        WS_METHODS.serverGetEnvironment,
        {},
        { timeoutMs: PEER_FIRST_CONTACT_TIMEOUT_MS },
      );
    },
    dispose: () => void transport.dispose(),
  };
};

interface ContactAttempt {
  failures: number;
  nextAtMs: number;
  /** The open probe while a contact is in flight. */
  probe: PeerProbe | null;
}

/**
 * Contacts each unbound online peer once, then again after a growing delay while it stays
 * unbound. A peer that leaves the unbound list (bound, offline or removed) is forgotten and
 * its open probe closed, so it starts fresh if it comes back. Nothing is sent to the peer
 * beyond the read-only descriptor request.
 */
export class PeerFirstContact {
  private readonly attempts = new Map<string, ContactAttempt>();
  private disposed = false;

  constructor(
    private readonly deps: {
      readonly openProbe: OpenPeerProbe;
      /** After each contact settles, either way: read the peer list again. */
      readonly onSettled: (peerId: string) => void;
      readonly now?: () => number;
    },
  ) {}

  sync(unboundPeerIds: readonly string[]): void {
    if (this.disposed) return;
    const wanted = new Set(unboundPeerIds);
    for (const [peerId, attempt] of this.attempts) {
      if (wanted.has(peerId)) continue;
      this.closeProbe(attempt);
      this.attempts.delete(peerId);
    }
    const nowMs = this.now();
    for (const peerId of wanted) {
      const attempt = this.attempts.get(peerId);
      if (attempt && (attempt.probe || nowMs < attempt.nextAtMs)) continue;
      this.contact(peerId, attempt?.failures ?? 0);
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const attempt of this.attempts.values()) this.closeProbe(attempt);
    this.attempts.clear();
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private closeProbe(attempt: ContactAttempt): void {
    const probe = attempt.probe;
    attempt.probe = null;
    probe?.dispose();
  }

  private contact(peerId: string, failures: number): void {
    const probe = this.deps.openProbe(peerId);
    const attempt: ContactAttempt = { failures, nextAtMs: Number.POSITIVE_INFINITY, probe };
    this.attempts.set(peerId, attempt);
    const settle = (contacted: boolean) => {
      // Already closed by `sync` (the peer left the list) or `dispose`.
      if (attempt.probe !== probe) return;
      this.closeProbe(attempt);
      if (!contacted) attempt.failures += 1;
      const delayMs = Math.min(
        PEER_FIRST_CONTACT_RETRY_MS * 2 ** Math.max(attempt.failures - 1, 0),
        PEER_FIRST_CONTACT_MAX_RETRY_MS,
      );
      attempt.nextAtMs = this.now() + delayMs;
      this.deps.onSettled(peerId);
    };
    let contactPromise: Promise<void>;
    try {
      contactPromise = probe.contact();
    } catch (error) {
      contactPromise = Promise.reject(error);
    }
    contactPromise.then(
      () => settle(true),
      () => settle(false),
    );
  }
}
