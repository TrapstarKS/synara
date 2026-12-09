// FILE: peerShellCache.test.ts
// Purpose: Unit-test the per-computer offline shell cache (#45).

import { EnvironmentId, OrchestrationThreadShell } from "@synara/contracts";
import { Schema } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import {
  MAX_CACHED_PEER_ENVIRONMENTS,
  MAX_CACHED_THREADS_PER_PEER,
  PEER_SHELL_CACHE_STORAGE_KEY,
  PEER_SHELL_CACHE_TTL_MS,
  forgetPeerShell,
  readCachedPeerShells,
  recordPeerShellSnapshot,
} from "./peerShellCache";
import { makeShellSnapshot } from "./storeTestFixtures";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const OTHER_PEER = EnvironmentId.makeUnsafe("env-other");
const NOW = Date.parse("2026-12-09T12:00:00.000Z");

type ShellThread = OrchestrationThreadShell;

// Decoding fills every defaulted field, so the fixture stays a valid shell thread.
const decodeShellThread = Schema.decodeUnknownSync(OrchestrationThreadShell);

function makeShellThread(id: string, overrides: Record<string, unknown> = {}): ShellThread {
  return decodeShellThread({
    id,
    projectId: "project-1",
    title: `Thread ${id}`,
    modelSelection: { provider: "codex", model: "gpt-5.3-codex" },
    runtimeMode: "full-access",
    branch: null,
    worktreePath: null,
    latestTurn: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    archivedAt: null,
    handoff: null,
    session: null,
    ...overrides,
  });
}

function snapshotWith(threads: ShellThread[], snapshotSequence = 2) {
  return { ...makeShellSnapshot(threads[0]!), threads, snapshotSequence };
}

class MemoryStorage implements Storage {
  readonly entries = new Map<string, string>();
  get length() {
    return this.entries.size;
  }
  key(index: number) {
    return [...this.entries.keys()][index] ?? null;
  }
  getItem(key: string) {
    return this.entries.get(key) ?? null;
  }
  setItem(key: string, value: string) {
    this.entries.set(key, value);
  }
  removeItem(key: string) {
    this.entries.delete(key);
  }
  clear() {
    this.entries.clear();
  }
}

function cachedThreadIds(storage: Storage, environmentId = PEER, now = NOW) {
  return readCachedPeerShells({ storage, now })
    .get(environmentId)
    ?.threads.map((thread) => thread.id);
}

describe("peerShellCache", () => {
  let storage: MemoryStorage;

  beforeEach(() => {
    storage = new MemoryStorage();
  });

  it("restores the last saved shell of a computer", () => {
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("a")]), { storage, now: NOW });

    const restored = readCachedPeerShells({ storage, now: NOW }).get(PEER);
    expect(restored?.threads.map((thread) => thread.title)).toEqual(["Thread a"]);
    expect(restored?.projects).toHaveLength(1);
  });

  it("partial snapshot does not delete thread", () => {
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("a"), makeShellThread("b")]), {
      storage,
      now: NOW,
    });
    recordPeerShellSnapshot(
      PEER,
      snapshotWith([makeShellThread("b", { title: "Renamed" }), makeShellThread("c")], 3),
      { storage, now: NOW },
    );

    const restored = readCachedPeerShells({ storage, now: NOW }).get(PEER);
    expect(restored?.threads.map((thread) => [thread.id, thread.title])).toEqual([
      ["a", "Thread a"],
      ["b", "Renamed"],
      ["c", "Thread c"],
    ]);
    expect(restored?.snapshotSequence).toBe(3);
  });

  it("a complete snapshot replaces the cached threads", () => {
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("a"), makeShellThread("b")]), {
      storage,
      now: NOW,
    });
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("b")], 3), {
      storage,
      now: NOW,
      complete: true,
    });

    expect(cachedThreadIds(storage)).toEqual(["b"]);
  });

  it("remove clears cache", () => {
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("a")]), { storage, now: NOW });
    recordPeerShellSnapshot(OTHER_PEER, snapshotWith([makeShellThread("x")]), {
      storage,
      now: NOW,
    });

    forgetPeerShell(PEER, { storage, now: NOW });

    expect(cachedThreadIds(storage, PEER)).toBeUndefined();
    expect(cachedThreadIds(storage, OTHER_PEER)).toEqual(["x"]);
    forgetPeerShell(OTHER_PEER, { storage, now: NOW });
    expect(storage.getItem(PEER_SHELL_CACHE_STORAGE_KEY)).toBeNull();
  });

  it("keeps shell metadata only, without the latest reply preview", () => {
    recordPeerShellSnapshot(
      PEER,
      snapshotWith([makeShellThread("a", { latestReplyPreview: "secret reply text" })]),
      { storage, now: NOW },
    );

    expect(storage.getItem(PEER_SHELL_CACHE_STORAGE_KEY)).not.toContain("secret reply text");
    expect(readCachedPeerShells({ storage, now: NOW }).get(PEER)?.threads[0]?.title).toBe(
      "Thread a",
    );
  });

  it("expires entries after the TTL", () => {
    recordPeerShellSnapshot(PEER, snapshotWith([makeShellThread("a")]), { storage, now: NOW });

    expect(cachedThreadIds(storage, PEER, NOW + PEER_SHELL_CACHE_TTL_MS)).toEqual(["a"]);
    expect(cachedThreadIds(storage, PEER, NOW + PEER_SHELL_CACHE_TTL_MS + 1)).toBeUndefined();
  });

  it("bounds threads per computer to the most recently updated", () => {
    const threads = Array.from({ length: MAX_CACHED_THREADS_PER_PEER + 5 }, (_, index) =>
      makeShellThread(`t${index}`, {
        updatedAt: new Date(Date.parse("2026-12-01T00:00:00.000Z") + index * 1000).toISOString(),
      }),
    );
    recordPeerShellSnapshot(PEER, snapshotWith(threads), { storage, now: NOW });

    const ids = cachedThreadIds(storage) ?? [];
    expect(ids).toHaveLength(MAX_CACHED_THREADS_PER_PEER);
    expect(ids).not.toContain("t0");
    expect(ids).toContain(`t${MAX_CACHED_THREADS_PER_PEER + 4}`);
  });

  it("bounds the number of cached computers, keeping the most recent", () => {
    for (let index = 0; index <= MAX_CACHED_PEER_ENVIRONMENTS; index += 1) {
      recordPeerShellSnapshot(
        EnvironmentId.makeUnsafe(`env-${index}`),
        snapshotWith([makeShellThread("a")]),
        { storage, now: NOW + index },
      );
    }

    const cached = readCachedPeerShells({ storage, now: NOW + 100 });
    expect(cached.size).toBe(MAX_CACHED_PEER_ENVIRONMENTS);
    expect(cached.has(EnvironmentId.makeUnsafe("env-0"))).toBe(false);
  });

  it("drops malformed entries and corrupt JSON", () => {
    storage.setItem(
      PEER_SHELL_CACHE_STORAGE_KEY,
      JSON.stringify({ [PEER]: { savedAt: NOW, snapshot: { threads: "nope" } } }),
    );
    expect(readCachedPeerShells({ storage, now: NOW }).size).toBe(0);

    storage.setItem(PEER_SHELL_CACHE_STORAGE_KEY, "{not json");
    expect(readCachedPeerShells({ storage, now: NOW }).size).toBe(0);
  });
});
