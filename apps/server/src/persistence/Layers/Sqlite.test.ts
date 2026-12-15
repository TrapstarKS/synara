import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, Layer } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { afterEach, describe, expect, it, vi } from "vitest";

import { runSqliteRollbackProbe } from "./sqliteRollbackProbe.ts";
import { makeSqlitePersistenceLive, SqlitePersistenceMemory } from "./Sqlite.ts";
import { resolveSqliteMemoryBudget } from "../sqliteMemoryBudget.ts";
import { runProcess } from "../../processRunner.ts";

const tempDirectories: Array<string> = [];

async function makeDbPath(): Promise<string> {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "synara-sqlite-live-"));
  tempDirectories.push(directory);
  return path.join(directory, "state.sqlite");
}

async function createNormalWalSnapshot(dbPath: string): Promise<Buffer> {
  const seedPath = `${dbPath}.seed`;
  const seed = new DatabaseSync(seedPath);
  try {
    seed.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE recovery_probe(value TEXT NOT NULL);
    `);
    seed.prepare("INSERT INTO recovery_probe(value) VALUES (?)").run("survives-recovery");
    await Promise.all(
      ["", "-wal", "-shm"].map((suffix) =>
        fs.copyFile(`${seedPath}${suffix}`, `${dbPath}${suffix}`),
      ),
    );
    return fs.readFile(`${dbPath}-shm`);
  } finally {
    seed.close();
  }
}

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(
    tempDirectories.splice(0).map((directory) => fs.rm(directory, { recursive: true })),
  );
});

it("restores a fresh in-memory database with a working full-text index", async () => {
  const useIndex = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO mind_memories
      (id, project_id, text, type, text_hash, peak_weight, created_at, last_accessed_at)
      VALUES ('probe', 'project', 'needle', 'semantic', 'hash', 1, 'now', 'now')`;
    const rows = yield* sql<{ text: string }>`
      SELECT text FROM mind_memories_fts WHERE mind_memories_fts MATCH 'needle'`;
    expect(rows).toEqual([{ text: "needle" }]);
  });
  await Effect.runPromise(useIndex.pipe(Effect.provide(SqlitePersistenceMemory)));
  await Effect.runPromise(useIndex.pipe(Effect.provide(SqlitePersistenceMemory)));
});

describe("SQLite persistence", () => {
  it.each(["node", "bun"])(
    "keeps writes inside their transaction after SQLite errors on %s",
    async (runtime) => {
      const dbPath = await makeDbPath();
      if (runtime === "node") {
        await runSqliteRollbackProbe(dbPath);
      } else {
        const probe = new URL("./sqliteRollbackProbe.ts", import.meta.url);
        const source = `import { runSqliteRollbackProbe } from ${JSON.stringify(probe.href)};
        await runSqliteRollbackProbe(process.argv[1]);`;
        await runProcess("bun", ["--eval", source, dbPath], { timeoutMs: 10_000 });
      }
      const reopened = new DatabaseSync(dbPath);
      try {
        expect(reopened.prepare("SELECT id FROM probe ORDER BY id").all()).toEqual([
          { id: 1 },
          { id: 5 },
          { id: 7 },
        ]);
        expect(reopened.prepare("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
      } finally {
        reopened.close();
      }
    },
  );

  it("enables incremental reclamation before Bun's client can create a WAL database", async () => {
    const dbPath = await makeDbPath();
    const source = `
      import { Effect, Layer } from "effect";
      import * as NodeServices from "@effect/platform-node/NodeServices";
      import * as SqlClient from "effect/unstable/sql/SqlClient";
      import { makeSqlitePersistenceLive, SqlitePersistenceMemory } from ${JSON.stringify(new URL("./Sqlite.ts", import.meta.url).href)};
      await Effect.runPromise(Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [mode] = yield* sql\x60PRAGMA auto_vacuum\x60;
        if (mode.auto_vacuum !== 2) throw new Error("New Bun database did not enable incremental reclamation");
      }).pipe(Effect.provide(makeSqlitePersistenceLive(process.argv[1]).pipe(Layer.provide(NodeServices.layer)))));
    `;
    await runProcess("bun", ["--eval", source, dbPath], { timeoutMs: 10_000 });
  });

  it("owns the live WAL exclusively without exposing a shared-memory sidecar", async () => {
    const dbPath = await makeDbPath();

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const [lockingMode] = yield* sql<{ readonly locking_mode: string }>`
          PRAGMA locking_mode;
        `;
        const [journalMode] = yield* sql<{ readonly journal_mode: string }>`
          PRAGMA journal_mode;
        `;

        expect(lockingMode?.locking_mode).toBe("exclusive");
        expect(journalMode?.journal_mode).toBe("wal");

        // Large-database tuning must actually take effect, not silently
        // no-op: a reverted or ignored cache_size reintroduces multi-minute
        // startups on multi-GB event logs. mmap_size may be capped by the
        // runtime build, so only require that mapping is enabled at all.
        const [cacheSize] = yield* sql<{ readonly cache_size: number }>`
          PRAGMA cache_size;
        `;
        const [mmapSize] = yield* sql<{ readonly mmap_size: number }>`
          PRAGMA mmap_size;
        `;
        expect(cacheSize?.cache_size).toBe(
          resolveSqliteMemoryBudget(os.totalmem()).cacheSizePragma,
        );
        expect(mmapSize?.mmap_size).toBeGreaterThan(0);

        yield* sql`CREATE TABLE ownership_probe(value TEXT NOT NULL)`;
        yield* sql`INSERT INTO ownership_probe(value) VALUES ('owned-by-synara')`;
        yield* Effect.promise(async () => {
          await expect(fs.stat(`${dbPath}-shm`)).rejects.toMatchObject({ code: "ENOENT" });
        });

        let external: DatabaseSync | undefined;
        expect(() => {
          external = new DatabaseSync(dbPath, { readOnly: true });
          external.prepare("SELECT value FROM ownership_probe").get();
        }).toThrow(/database is locked/i);
        external?.close();

        const rows = yield* sql<{ readonly value: string }>`
          SELECT value FROM ownership_probe
        `;
        expect(rows).toEqual([{ value: "owned-by-synara" }]);
        yield* Effect.promise(async () => {
          await expect(fs.stat(`${dbPath}-shm`)).rejects.toMatchObject({ code: "ENOENT" });
        });
      }).pipe(
        Effect.provide(makeSqlitePersistenceLive(dbPath).pipe(Layer.provide(NodeServices.layer))),
      ),
    );
  });

  it("recovers an existing WAL without touching its stale shared-memory sidecar", async () => {
    const dbPath = await makeDbPath();
    const staleShm = await createNormalWalSnapshot(dbPath);

    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql<{ readonly value: string }>`
          SELECT value FROM recovery_probe
        `;
        const [lockingMode] = yield* sql<{ readonly locking_mode: string }>`
          PRAGMA locking_mode;
        `;

        expect(rows).toEqual([{ value: "survives-recovery" }]);
        expect(lockingMode?.locking_mode).toBe("exclusive");
        yield* Effect.promise(async () => {
          expect(await fs.readFile(`${dbPath}-shm`)).toEqual(staleShm);
        });
      }).pipe(
        Effect.provide(makeSqlitePersistenceLive(dbPath).pipe(Layer.provide(NodeServices.layer))),
      ),
    );

    expect(await fs.readFile(`${dbPath}-shm`)).toEqual(staleShm);
  });
});
