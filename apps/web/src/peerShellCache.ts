// FILE: peerShellCache.ts
// Purpose: Keeps the last known shell (spaces, projects, thread metadata) of each peer
//          computer, so an offline computer stays visible after a reload (#45).
// Exports: Snapshot recording, cache reads for hydration, and removal when a computer
//          is removed.
//
// Storage is the window's execution-scoped localStorage, which is already separate per
// flavor (Stable and Beta run on different origins) and per local environment. Only
// shell metadata is kept: no messages, activities or plans, and the thread's latest reply
// preview is dropped because it is transcript text. Entries expire after a TTL and the
// cache is bounded in computers, threads per computer, and serialized size.

import {
  type EnvironmentId,
  OrchestrationShellSnapshot,
  type OrchestrationThreadShell,
} from "@synara/contracts";
import { Schema } from "effect";

import { executionStorage } from "./lib/hosts/executionStorage";
import { isPlainObject, sanitizeStringKeyedRecord } from "./persistedRecord";

export const PEER_SHELL_CACHE_STORAGE_KEY = "synara:peer-shell-cache:v1";
export const PEER_SHELL_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
export const MAX_CACHED_PEER_ENVIRONMENTS = 8;
export const MAX_CACHED_THREADS_PER_PEER = 300;
export const MAX_CACHED_PEER_ENTRY_CHARS = 512 * 1024;

interface CachedPeerShell {
  /** This device's clock when the entry was written; only used for the TTL. */
  readonly savedAt: number;
  readonly snapshot: OrchestrationShellSnapshot;
}

type CachedPeerShells = Record<string, CachedPeerShell>;

export interface RecordPeerShellOptions {
  /**
   * A complete snapshot is authoritative and replaces the cached shell. A partial one
   * (the default) only adds or updates entries: something missing from it is not proof
   * that it was deleted, so cached threads and projects are kept.
   */
  readonly complete?: boolean;
  readonly now?: number;
  readonly storage?: Storage;
}

const decodeSnapshot = Schema.decodeUnknownOption(OrchestrationShellSnapshot);
const encodeSnapshot = Schema.encodeUnknownOption(OrchestrationShellSnapshot);

function resolveStorage(storage: Storage | undefined): Storage | null {
  if (storage) return storage;
  if (typeof window === "undefined") return null;
  return executionStorage;
}

function readCache(storage: Storage, now: number): CachedPeerShells {
  let parsed: unknown = null;
  try {
    const raw = storage.getItem(PEER_SHELL_CACHE_STORAGE_KEY);
    // SAFETY: localStorage is only writable by same-origin scripts; every entry is
    // decoded with the contract schema below and a malformed entry is dropped.
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    return {};
  }
  if (!isPlainObject(parsed)) return {};
  return sanitizeStringKeyedRecord(parsed, (entry) => {
    if (!isPlainObject(entry)) return null;
    const savedAt = entry.savedAt;
    if (typeof savedAt !== "number" || !Number.isFinite(savedAt)) return null;
    if (now - savedAt > PEER_SHELL_CACHE_TTL_MS) return null;
    const snapshot = decodeSnapshot(entry.snapshot);
    return snapshot._tag === "Some" ? { savedAt, snapshot: snapshot.value } : null;
  });
}

function writeCache(storage: Storage, cache: CachedPeerShells): void {
  const encoded: Record<string, { savedAt: number; snapshot: unknown }> = {};
  for (const [environmentId, entry] of Object.entries(cache)) {
    const snapshot = encodeSnapshot(entry.snapshot);
    if (snapshot._tag === "None") continue;
    const serialized = JSON.stringify(snapshot.value);
    // One oversized computer must not push every other computer out of the quota.
    if (serialized.length > MAX_CACHED_PEER_ENTRY_CHARS) continue;
    encoded[environmentId] = { savedAt: entry.savedAt, snapshot: snapshot.value };
  }
  try {
    if (Object.keys(encoded).length === 0) {
      storage.removeItem(PEER_SHELL_CACHE_STORAGE_KEY);
    } else {
      storage.setItem(PEER_SHELL_CACHE_STORAGE_KEY, JSON.stringify(encoded));
    }
  } catch (error) {
    // Quota/private-mode failures only cost the offline view after a reload.
    console.debug("Failed to persist the peer shell cache", error);
  }
}

/** Shell metadata only: the latest reply preview is transcript text. */
function toCachedThread(thread: OrchestrationThreadShell): OrchestrationThreadShell {
  if (thread.latestReplyPreview === undefined) return thread;
  const { latestReplyPreview: _preview, ...shell } = thread;
  return shell;
}

function mergeById<T extends { readonly id: string }>(
  previous: ReadonlyArray<T>,
  incoming: ReadonlyArray<T>,
): T[] {
  const incomingById = new Map(incoming.map((entry) => [entry.id, entry]));
  const merged = previous.map((entry) => incomingById.get(entry.id) ?? entry);
  const previousIds = new Set(previous.map((entry) => entry.id));
  for (const entry of incoming) {
    if (!previousIds.has(entry.id)) merged.push(entry);
  }
  return merged;
}

/** Keeps the most recently updated threads, in their original order. */
function boundThreads(
  threads: ReadonlyArray<OrchestrationThreadShell>,
): ReadonlyArray<OrchestrationThreadShell> {
  if (threads.length <= MAX_CACHED_THREADS_PER_PEER) return threads;
  const kept = new Set(
    threads
      .toSorted((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, MAX_CACHED_THREADS_PER_PEER)
      .map((thread) => thread.id),
  );
  return threads.filter((thread) => kept.has(thread.id));
}

/**
 * Merges a peer's shell snapshot into its cached shell. Exported for tests; callers use
 * `recordPeerShellSnapshot`.
 */
export function mergePeerShellSnapshot(
  previous: OrchestrationShellSnapshot | undefined,
  incoming: OrchestrationShellSnapshot,
  options: { readonly complete?: boolean } = {},
): OrchestrationShellSnapshot {
  const incomingThreads = incoming.threads.map(toCachedThread);
  if (!previous || options.complete === true) {
    return { ...incoming, threads: boundThreads(incomingThreads) };
  }
  return {
    ...incoming,
    snapshotSequence: Math.max(previous.snapshotSequence, incoming.snapshotSequence),
    spaces: mergeById(previous.spaces, incoming.spaces),
    projects: mergeById(previous.projects, incoming.projects),
    threads: boundThreads(mergeById(previous.threads, incomingThreads)),
  };
}

/** Saves the latest shell of a peer computer. The local computer is never cached here. */
export function recordPeerShellSnapshot(
  environmentId: EnvironmentId,
  snapshot: OrchestrationShellSnapshot,
  options: RecordPeerShellOptions = {},
): void {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  const now = options.now ?? Date.now();
  const cache = readCache(storage, now);
  const merged = mergePeerShellSnapshot(cache[environmentId]?.snapshot, snapshot, options);
  const { [environmentId]: _previous, ...others } = cache;
  // Most recently saved computers win when the cache is full.
  const kept = Object.entries(others)
    .toSorted(([, left], [, right]) => right.savedAt - left.savedAt)
    .slice(0, MAX_CACHED_PEER_ENVIRONMENTS - 1);
  writeCache(storage, {
    ...Object.fromEntries(kept),
    [environmentId]: { savedAt: now, snapshot: merged },
  });
}

/** Every unexpired cached peer shell, keyed by environment id. */
export function readCachedPeerShells(
  options: { readonly now?: number; readonly storage?: Storage } = {},
): ReadonlyMap<EnvironmentId, OrchestrationShellSnapshot> {
  const storage = resolveStorage(options.storage);
  if (!storage) return new Map();
  const cache = readCache(storage, options.now ?? Date.now());
  return new Map(
    Object.entries(cache).map(([environmentId, entry]) => [
      environmentId as EnvironmentId,
      entry.snapshot,
    ]),
  );
}

/** Drops a computer's cached shell (computer removed or unpaired). */
export function forgetPeerShell(
  environmentId: EnvironmentId,
  options: { readonly now?: number; readonly storage?: Storage } = {},
): void {
  const storage = resolveStorage(options.storage);
  if (!storage) return;
  const cache = readCache(storage, options.now ?? Date.now());
  if (!(environmentId in cache)) return;
  const { [environmentId]: _removed, ...rest } = cache;
  writeCache(storage, rest);
}
