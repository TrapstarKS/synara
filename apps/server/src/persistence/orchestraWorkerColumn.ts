// FILE: orchestraWorkerColumn.ts
// Purpose: SQLite column codec for `projection_threads.orchestra_worker_json`.
// Layer: Server persistence
// Exports: OrchestraWorkerJsonColumn, OrchestraRoleColumn

import { ModelSelection } from "@synara/contracts";
import { Effect, Option, Schema, SchemaTransformation } from "effect";
import * as SchemaGetter from "effect/SchemaGetter";

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

// A corrupted or unreadable worker target must not hide the thread from every snapshot.
// It decodes as `null` (Orchestra off) and logs, so the user can pick the worker again.
export const OrchestraWorkerJsonColumn = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(
    Schema.NullOr(Schema.toType(ModelSelection)),
    SchemaTransformation.transformOrFail({
      decode: (value: string | null) => {
        if (value === null) return Effect.succeed(null);
        let parsed: unknown;
        try {
          parsed = JSON.parse(value);
        } catch {
          parsed = undefined;
        }
        const decoded = decodeModelSelection(parsed);
        return Option.isSome(decoded)
          ? Effect.succeed(decoded.value)
          : Effect.logWarning("Ignoring malformed orchestra_worker_json; Orchestra is off").pipe(
              Effect.as(null),
            );
      },
      encode: (worker: ModelSelection | null) =>
        Effect.succeed(worker === null ? null : JSON.stringify(worker)),
    }),
  ),
);

// Unknown roles (a newer build's value) read as no role instead of failing the row.
export const OrchestraRoleColumn = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(Schema.NullOr(Schema.Literal("worker")), {
    decode: SchemaGetter.transform((value: string | null) =>
      value === "worker" ? ("worker" as const) : null,
    ),
    encode: SchemaGetter.transform((role: "worker" | null): string | null => role),
  }),
);
