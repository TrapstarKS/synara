/**
 * Additive hub delivery state for boot reclaim and head-of-queue quarantine:
 * - `project_agent_receipts.boot_id`: which server boot wrote the receipt, so a later boot can
 *   reclaim work a crashed boot left unfinished.
 * - `project_agent_event_inbox.delivery_attempts`: how many times an inbox event was delivered,
 *   so a repeatedly failing head can be quarantined instead of blocking later wakes.
 * Older builds ignore both columns.
 */
import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const receiptColumns = yield* sql<{ name: string }>`PRAGMA table_info(project_agent_receipts)`;
  if (!receiptColumns.some((column) => column.name === "boot_id")) {
    yield* sql`ALTER TABLE project_agent_receipts ADD COLUMN boot_id TEXT`;
  }
  const inboxColumns = yield* sql<{ name: string }>`PRAGMA table_info(project_agent_event_inbox)`;
  if (!inboxColumns.some((column) => column.name === "delivery_attempts")) {
    yield* sql`ALTER TABLE project_agent_event_inbox
      ADD COLUMN delivery_attempts INTEGER NOT NULL DEFAULT 0`;
  }
});
