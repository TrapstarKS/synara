/**
 * Short-lived, per-principal cache for hosted agentes.chat reads.
 *
 * Several tabs and remote clients reading the same hosted view at once must
 * not multiply calls to the hosted workspace. Each entry is keyed by the
 * reading principal, the connector, the view and its arguments, so one
 * principal never receives another principal's cached result.
 *
 * - Concurrent reads of the same key share a single in-flight load.
 * - Successful results live for `ttlMs`; failures are never cached.
 * - The cache holds at most `maxEntries` results and evicts the least
 *   recently used one when full.
 * - `invalidate(connectorId)` drops cached and in-flight entries for a
 *   connector; a load that was in flight during invalidation is still returned
 *   to its callers but is not stored.
 */

export const HOSTED_BOTS_CACHE_DEFAULT_TTL_MS = 5_000;
export const HOSTED_BOTS_CACHE_DEFAULT_MAX_ENTRIES = 200;

export interface HostedBotsCachePrincipal {
  readonly ownerKind: string;
  readonly ownerId: string;
}

export interface HostedBotsCacheKey {
  readonly principal: HostedBotsCachePrincipal;
  readonly connectorId: string;
  readonly view: string;
  /** View arguments (scope, page cursor, ids). Must be JSON-serializable. */
  readonly args?: unknown;
}

export interface HostedBotsCacheOptions {
  readonly ttlMs?: number;
  readonly maxEntries?: number;
  readonly now?: () => number;
}

interface CachedEntry {
  readonly connectorId: string;
  readonly value: unknown;
  readonly expiresAtMs: number;
}

interface InFlightEntry {
  readonly connectorId: string;
  readonly generation: number;
  readonly promise: Promise<unknown>;
}

/**
 * Encodes the key as a JSON array so ids that contain `:` (for example
 * `remote-device:…` principals) cannot collide with a different split.
 */
export function hostedBotsCacheKey(key: HostedBotsCacheKey): string {
  return JSON.stringify([
    key.principal.ownerKind,
    key.principal.ownerId,
    key.connectorId,
    key.view,
    key.args ?? null,
  ]);
}

export class HostedBotsCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly cached = new Map<string, CachedEntry>();
  private readonly inFlight = new Map<string, InFlightEntry>();
  private readonly generationByConnector = new Map<string, number>();

  constructor(options: HostedBotsCacheOptions = {}) {
    this.ttlMs = Math.max(0, options.ttlMs ?? HOSTED_BOTS_CACHE_DEFAULT_TTL_MS);
    this.maxEntries = Math.max(
      1,
      Math.floor(options.maxEntries ?? HOSTED_BOTS_CACHE_DEFAULT_MAX_ENTRIES),
    );
    this.now = options.now ?? Date.now;
  }

  /** Returns the cached value for `key`, or runs `load` once for all concurrent callers. */
  read<T>(key: HostedBotsCacheKey, load: () => Promise<T>): Promise<T> {
    const encoded = hostedBotsCacheKey(key);
    const hit = this.cached.get(encoded);
    if (hit) {
      if (hit.expiresAtMs > this.now()) {
        // Refresh recency for LRU eviction.
        this.cached.delete(encoded);
        this.cached.set(encoded, hit);
        return Promise.resolve(hit.value as T);
      }
      this.cached.delete(encoded);
    }

    const pending = this.inFlight.get(encoded);
    if (pending) return pending.promise as Promise<T>;

    const connectorId = key.connectorId;
    const generation = this.generationOf(connectorId);
    const promise = (async () => load())().then(
      (value) => {
        this.settle(encoded, promise);
        if (this.generationOf(connectorId) === generation && this.ttlMs > 0) {
          this.store(encoded, { connectorId, value, expiresAtMs: this.now() + this.ttlMs });
        }
        return value;
      },
      (error: unknown) => {
        this.settle(encoded, promise);
        throw error;
      },
    );
    this.inFlight.set(encoded, { connectorId, generation, promise });
    return promise;
  }

  /** Drops cached and in-flight entries for a connector that changed or was removed. */
  invalidate(connectorId: string): void {
    this.generationByConnector.set(connectorId, this.generationOf(connectorId) + 1);
    for (const [encoded, entry] of this.cached) {
      if (entry.connectorId === connectorId) this.cached.delete(encoded);
    }
    for (const [encoded, entry] of this.inFlight) {
      if (entry.connectorId === connectorId) this.inFlight.delete(encoded);
    }
  }

  clear(): void {
    this.cached.clear();
    this.inFlight.clear();
    this.generationByConnector.clear();
  }

  get size(): number {
    return this.cached.size;
  }

  private generationOf(connectorId: string): number {
    return this.generationByConnector.get(connectorId) ?? 0;
  }

  private settle(encoded: string, promise: Promise<unknown>): void {
    // A newer load may own the slot after invalidation; only remove our own.
    if (this.inFlight.get(encoded)?.promise === promise) this.inFlight.delete(encoded);
  }

  private store(encoded: string, entry: CachedEntry): void {
    this.cached.delete(encoded);
    this.cached.set(encoded, entry);
    while (this.cached.size > this.maxEntries) {
      const oldest = this.cached.keys().next().value;
      if (oldest === undefined) break;
      this.cached.delete(oldest);
    }
  }
}
