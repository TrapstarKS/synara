import { assert, it } from "@effect/vitest";
import { EnvironmentId } from "@synara/contracts";
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { makeRemotePairingQueries } from "../Layers/AuthPairingLinksRemote.ts";
import { runMigrations } from "../Migrations.ts";
import * as NodeSqliteClient from "../NodeSqliteClient.ts";
import repair from "./152_ImportedScopedAuth.ts";

it.effect(
  "issues new invitations while keeping imported scoped credentials isolated across replay",
  () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 155 });
      // Recreate the imported schema before applying the remote pairing migrations.
      yield* sql`ALTER TABLE auth_pairing_links RENAME COLUMN role TO scopes`;
      yield* sql`ALTER TABLE auth_pairing_links ADD COLUMN proof_key_thumbprint TEXT`;
      yield* sql`ALTER TABLE auth_sessions RENAME COLUMN role TO scopes`;
      yield* runMigrations({ toMigrationInclusive: 191 });
      yield* sql`INSERT INTO auth_pairing_links (id, credential, method, scopes, subject, created_at, expires_at, proof_key_thumbprint)
      VALUES ('old-link', 'old-credential', 'one-time-token', '[]', 'old-user', '2026-07-05', '2027-01-01', 'old-thumbprint')`;
      yield* sql`INSERT INTO auth_sessions (session_id, method, scopes, subject, client_label, issued_at, expires_at)
      VALUES ('old-session', 'bearer-session-token', '[]', 'old-user', 'Legacy Desktop', '2026-07-05', '2026-08-04')`;

      const previousLinks = yield* sql`SELECT * FROM auth_pairing_links`;
      const previousSessions = yield* sql`SELECT * FROM auth_sessions`;
      yield* runMigrations();

      const pairing = makeRemotePairingQueries(sql);
      const scope = {
        accountAuthority: "https://accounts.example.test/api/v1",
        environmentId: EnvironmentId.makeUnsafe("test-mac"),
        organizationId: "test-org",
        userId: "test-owner",
        rootFingerprint: "a".repeat(64),
      };
      yield* pairing.create({
        scope,
        id: "new-invite",
        credentialHash: "b".repeat(64),
        createdAt: "2026-12-10T12:00:00Z",
        expiresAt: "2026-12-10T12:09:00Z",
      });
      yield* sql`INSERT INTO auth_sessions (session_id, method, role, subject, access_origin, issued_at, expires_at)
      VALUES ('new-session', 'bearer-session-token', 'client', 'test-owner', 'remote', '2026-12-10', '2027-01-01')`;
      yield* repair;

      assert.deepStrictEqual(
        yield* sql`SELECT * FROM imported_scoped_auth_pairing_links`,
        previousLinks,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM imported_scoped_auth_sessions`,
        previousSessions,
      );
      assert.deepStrictEqual(yield* sql`SELECT session_id, role FROM auth_sessions`, [
        { session_id: "new-session", role: "client" },
      ]);
      assert.deepStrictEqual(yield* sql`SELECT id FROM auth_pairing_links`, [{ id: "new-invite" }]);
      assert.strictEqual((yield* pairing.get(scope, "new-invite"))?.id, "new-invite");
    }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);

it.effect("is a no-op when the fork lineage replays from 185 over live auth rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* runMigrations();
    yield* sql`INSERT INTO auth_sessions (session_id, method, role, subject, access_origin, issued_at, expires_at)
      VALUES ('live-session', 'bearer-session-token', 'client', 'test-owner', 'remote', '2026-12-10', '2027-01-01')`;
    const readAuth = Effect.all({
      sessions: sql`SELECT * FROM auth_sessions`,
      links: sql`SELECT * FROM auth_pairing_links`,
    });
    const before = yield* readAuth;

    // Hub messaging landing at 185/186 later truncates the tracker there and replays 185 onward.
    yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id >= 185`;
    yield* runMigrations();

    assert.deepStrictEqual(yield* readAuth, before);
    assert.deepStrictEqual(
      yield* sql`SELECT name FROM sqlite_master WHERE name LIKE 'imported_scoped_%'`,
      [],
    );
  }).pipe(Effect.provide(NodeSqliteClient.layerMemory())),
);
