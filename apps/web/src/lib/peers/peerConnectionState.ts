// Connection state of each paired computer as this window sees it. Pure: the
// inputs are the companion's link state (`peers.list` today, the bridge's
// `peer.state` vocabulary from DEV-30), the peer relay transport's state and
// any refusal reported for the peer; time comes from an injected clock.
//
// A peer lost after being online (link or relay) is `reconnecting` until
// `offlineAfterMs` passes without it coming back, then `offline`. Nothing here
// clears thread data: a peer going away keeps its cached threads and pending
// approvals until the peer answers again.
import type { EnvironmentId } from "@synara/contracts";
import type { WsTransportState } from "../../wsTransportEvents";

export const PEER_CONNECTION_STATES = [
  "connecting",
  "online",
  "offline",
  "reconnecting",
  "unauthorized",
  "expired",
  "incompatible",
  "identity-mismatch",
  "removed",
] as const;
export type PeerConnectionState = (typeof PEER_CONNECTION_STATES)[number];

/** Link states the companion reports for a peer (`peer.state`, DEV-30). */
export type PeerLinkState =
  | "connecting"
  | "online"
  | "offline"
  | "reconnecting"
  | "unauthorized"
  | "expired";

/** Refusals that hold until the peer is re-paired or updated. */
export type PeerRefusal = "unauthorized" | "expired" | "incompatible" | "identity-mismatch";

/** Same offline deadline as the companion's bridge heartbeat (`BRIDGE_DEADLINE_MS`). */
export const PEER_OFFLINE_AFTER_MS = 15_000;

export interface PeerConnectionSignals {
  /** Still in the companion's peer list. */
  readonly listed: boolean;
  readonly link: PeerLinkState | null;
  /** The relay transport, or `null` while this window holds none for the peer. */
  readonly transport: WsTransportState | null;
  /** The current relay transport has opened at least once; until then it is only starting. */
  readonly relayOpened: boolean;
  readonly refusal: PeerRefusal | null;
  /** Last time the peer was seen online, or `null` if never in this window. */
  readonly lastOnlineAtMs: number | null;
}

/** The state for `signals` at `nowMs`. */
export function derivePeerConnectionState(
  signals: PeerConnectionSignals,
  nowMs: number,
  offlineAfterMs: number = PEER_OFFLINE_AFTER_MS,
): PeerConnectionState {
  if (!signals.listed) return "removed";
  if (signals.refusal) return signals.refusal;
  if (signals.transport === "incompatible") return "incompatible";
  const { link } = signals;
  if (link === "unauthorized" || link === "expired") return link;
  const transportUp =
    signals.transport === null ||
    signals.transport === "open" ||
    signals.transport === "disposed" ||
    (signals.transport === "connecting" && !signals.relayOpened);
  if (link === "online" && transportUp) return "online";
  // Lost (or never reached) the peer: the link dropped, is retrying, or the relay fell under it.
  if (signals.lastOnlineAtMs === null) return link === "offline" ? "offline" : "connecting";
  return nowMs - signals.lastOnlineAtMs < offlineAfterMs ? "reconnecting" : "offline";
}

export interface PeerConnectionClock {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): unknown;
  clearTimeout(handle: unknown): void;
}

const SYSTEM_CLOCK: PeerConnectionClock = {
  now: () => Date.now(),
  setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export interface PeerConnectionTrackerOptions {
  readonly clock?: PeerConnectionClock;
  readonly offlineAfterMs?: number;
  /** Called with every state that changed, once per change. */
  readonly onChange?: (environmentId: EnvironmentId, state: PeerConnectionState) => void;
}

interface Entry {
  signals: PeerConnectionSignals;
  state: PeerConnectionState;
  timer: unknown;
}

/** Keeps the derived state of every known peer and re-derives it when the deadline passes. */
export class PeerConnectionTracker {
  private readonly entries = new Map<EnvironmentId, Entry>();
  private readonly clock: PeerConnectionClock;
  private readonly offlineAfterMs: number;
  private disposed = false;

  constructor(private readonly options: PeerConnectionTrackerOptions = {}) {
    this.clock = options.clock ?? SYSTEM_CLOCK;
    this.offlineAfterMs = options.offlineAfterMs ?? PEER_OFFLINE_AFTER_MS;
  }

  /** Replaces the listed peers. A peer that leaves the list becomes `removed`. */
  syncPeers(
    peers: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly link: PeerLinkState }>,
  ): void {
    const listed = new Map(peers.map((peer) => [peer.environmentId, peer.link]));
    for (const [environmentId, entry] of this.entries) {
      if (!listed.has(environmentId) && entry.signals.listed) {
        this.update(environmentId, { listed: false });
      }
    }
    for (const [environmentId, link] of listed) {
      const entry = this.entries.get(environmentId);
      // Re-listing a removed peer starts it over; refusals belong to the old pairing.
      if (entry && !entry.signals.listed) {
        this.update(environmentId, { listed: true, link, refusal: null });
      } else {
        this.update(environmentId, { listed: true, link });
      }
    }
  }

  observeTransport(environmentId: EnvironmentId, transport: WsTransportState | null): void {
    if (!this.entries.has(environmentId)) return;
    this.update(environmentId, { transport });
  }

  /** Records (or clears, with `null`) a refusal reported for the peer. */
  reportRefusal(environmentId: EnvironmentId, refusal: PeerRefusal | null): void {
    if (!this.entries.has(environmentId)) return;
    this.update(environmentId, { refusal });
  }

  get(environmentId: EnvironmentId): PeerConnectionState | undefined {
    return this.entries.get(environmentId)?.state;
  }

  snapshot(): Record<EnvironmentId, PeerConnectionState> {
    const result: Record<EnvironmentId, PeerConnectionState> = {};
    for (const [environmentId, entry] of this.entries) result[environmentId] = entry.state;
    return result;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const entry of this.entries.values()) this.clearTimer(entry);
    this.entries.clear();
  }

  private update(environmentId: EnvironmentId, patch: Partial<PeerConnectionSignals>): void {
    if (this.disposed) return;
    const now = this.clock.now();
    const previous = this.entries.get(environmentId);
    const signals: { -readonly [K in keyof PeerConnectionSignals]: PeerConnectionSignals[K] } = {
      listed: false,
      link: null,
      transport: null,
      relayOpened: false,
      refusal: null,
      lastOnlineAtMs: null,
      ...previous?.signals,
      ...patch,
    };
    if (patch.transport === "open") signals.relayOpened = true;
    else if (patch.transport === null) signals.relayOpened = false;
    const entry: Entry = previous ?? { signals, state: "connecting", timer: undefined };
    entry.signals = signals;
    this.entries.set(environmentId, entry);
    this.evaluate(environmentId, entry, now, previous === undefined);
  }

  private evaluate(environmentId: EnvironmentId, entry: Entry, now: number, isNew: boolean): void {
    this.clearTimer(entry);
    // Online until this instant: the offline deadline counts from now.
    if (!isNew && entry.state === "online") {
      entry.signals = { ...entry.signals, lastOnlineAtMs: now };
    }
    let state = derivePeerConnectionState(entry.signals, now, this.offlineAfterMs);
    if (state === "online") {
      entry.signals = { ...entry.signals, lastOnlineAtMs: now };
    } else if (state === "reconnecting" && entry.signals.lastOnlineAtMs !== null) {
      const remaining = entry.signals.lastOnlineAtMs + this.offlineAfterMs - now;
      if (remaining > 0) {
        entry.timer = this.clock.setTimeout(() => {
          entry.timer = undefined;
          if (this.disposed || this.entries.get(environmentId) !== entry) return;
          this.evaluate(environmentId, entry, this.clock.now(), false);
        }, remaining);
      } else {
        state = "offline";
      }
    }
    if (!isNew && entry.state === state) return;
    entry.state = state;
    this.options.onChange?.(environmentId, state);
  }

  private clearTimer(entry: Entry): void {
    if (entry.timer === undefined) return;
    this.clock.clearTimeout(entry.timer);
    entry.timer = undefined;
  }
}
