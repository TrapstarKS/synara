import { Effect } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { columnExists } from "./schemaHelpers.ts";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  if (!(yield* columnExists(sql, "project_agent_configs", "connector_ids_json"))) {
    yield* sql.unsafe("ALTER TABLE project_agent_configs ADD COLUMN connector_ids_json TEXT");
  }
});
