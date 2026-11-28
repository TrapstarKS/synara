import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as SqliteClient from "./NodeSqliteClient.ts";

const layer = it.layer(SqliteClient.layerMemory());

layer("NodeSqliteClient", (it) => {
  it.effect("runs prepared queries and returns positional values", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;

      yield* sql`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT NOT NULL)`;
      yield* sql`INSERT INTO entries(name) VALUES (${"alpha"}), (${"beta"})`;

      const rows = yield* sql<{ readonly id: number; readonly name: string }>`
      SELECT id, name FROM entries ORDER BY id
    `;
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.name, "alpha");
      assert.equal(rows[1]?.name, "beta");

      const values = yield* sql`SELECT id, name FROM entries ORDER BY id`.values;
      assert.equal(values.length, 2);
      assert.equal(values[0]?.[1], "alpha");
      assert.equal(values[1]?.[1], "beta");
    }),
  );

  it.effect("keeps variable IN lists and large bindings out of the statement cache", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const [inList] = sql`SELECT 1 WHERE 1 IN ${sql.in([1, 2, 3, 4])}`.compile();
      const [shortList] = sql`SELECT 1 WHERE 1 IN ${sql.in([1, 2])}`.compile();

      assert.isFalse(SqliteClient.isCacheableStatement(inList, [1, 2, 3, 4]));
      assert.isTrue(SqliteClient.isCacheableStatement(shortList, [1, 2]));
      assert.isTrue(SqliteClient.isCacheableStatement("SELECT ?", ["small"]));
      assert.isFalse(SqliteClient.isCacheableStatement("SELECT ?", ["x".repeat(64 * 1024 + 1)]));
      assert.isFalse(
        SqliteClient.isCacheableStatement("SELECT ?", [new Uint8Array(64 * 1024 + 1)]),
      );

      // A large value through a statement that is already cached still runs.
      yield* sql`CREATE TABLE blobs(body TEXT NOT NULL)`;
      yield* sql`INSERT INTO blobs(body) VALUES (${"small"})`;
      yield* sql`INSERT INTO blobs(body) VALUES (${"y".repeat(100_000)})`;
      const rows = yield* sql<{ readonly size: number }>`
        SELECT length(body) AS size FROM blobs WHERE length(body) IN ${sql.in([5, 100_000, 1, 2])}
        ORDER BY size
      `;
      assert.deepStrictEqual(
        rows.map((row) => row.size),
        [5, 100_000],
      );
    }),
  );
});
