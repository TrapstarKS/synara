/**
 * External MCP push destinations (BOT-36): owner-managed CRUD over
 * `external_mcp_push_destinations` (migration 173).
 *
 * The webhook URL is a credential and the HMAC secret must never reach SQLite, so both
 * live only in the ServerSecretStore under `external-mcp-push:<id>:url|secret`. The row
 * keeps metadata and `secret_ref` (the secret-store name prefix, not a secret). Views
 * returned by this service never carry the URL or the secret.
 *
 * Validation:
 * - The URL must be `https:`, carry no userinfo, and its origin must equal the configured
 *   `hostedWorkspaceUrl` origin (the allowlist). Without a configured origin, creation is
 *   refused (fail closed). The sender (BOT-44) must not follow redirects.
 * - `projectIds` must be a non-empty subset of the integration's projects, checked with
 *   `ExternalMcpService.assertProject`, and the integration must be active.
 * - Origin filter (D8): only threads created by the integration, plus their `blocked`
 *   interactions. It is the only accepted value.
 *
 * Routing (BOT-107): a destination may name a bot binding (`bindingId`) of its own
 * integration whose project it covers. Threads created by that binding's agent go only
 * to the binding's destinations; the rest fall back to the integration destinations
 * (no `bindingId`). The consumer (BOT-42) applies the route.
 *
 * Per the BOT-31 review, each destination owns one cursor row in
 * `orchestration_consumer_state` (`external-mcp-push.v1:<id>`), seeded at the current
 * MAX(orchestration_events.sequence) on create (no backfill) and deleted on remove.
 */
import * as Crypto from "node:crypto";

import { Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import {
  ServerSecretStore,
  type ServerSecretStoreShape,
} from "../../auth/Services/ServerSecretStore";
import { ServerSettingsService } from "../../serverSettings";
import {
  ExternalMcpError,
  ExternalMcpService,
  type ExternalMcpServiceShape,
  type ExternalMcpVerifiedClient,
} from "../Services/ExternalMcpService";
import {
  ExternalMcpRepository,
  type ExternalMcpRepositoryShape,
} from "../Services/ExternalMcpRepository";
import { normalizeHostedWorkspaceOrigin } from "@synara/shared/hostedWorkspace";
import { cancelPendingForDestination } from "./pushOutbox";

export const PUSH_ORIGIN_FILTER_OWN_THREADS = "own-threads" as const;
export type ExternalMcpPushOriginFilter = typeof PUSH_ORIGIN_FILTER_OWN_THREADS;
export type ExternalMcpPushDestinationStatus = "active" | "needs-reconfigure";

const MAX_URL_LENGTH = 2048;
const MIN_SECRET_LENGTH = 16;
const MAX_SECRET_LENGTH = 1024;
const MAX_PROJECT_IDS = 200;

export const pushSecretRef = (destinationId: string) => `external-mcp-push:${destinationId}`;
export const pushUrlSecretName = (destinationId: string) => `${pushSecretRef(destinationId)}:url`;
export const pushSigningSecretName = (destinationId: string) =>
  `${pushSecretRef(destinationId)}:secret`;
export const pushCursorConsumerName = (destinationId: string) =>
  `external-mcp-push.v1:${destinationId}`;

/** Owner-facing view. Never includes the webhook URL or the signing secret. */
export interface ExternalMcpPushDestinationView {
  readonly destinationId: string;
  readonly integrationId: string;
  readonly projectIds: ReadonlyArray<string>;
  readonly originFilter: ExternalMcpPushOriginFilter;
  readonly status: ExternalMcpPushDestinationStatus;
  readonly bindingId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface CreatePushDestinationInput {
  readonly integrationId: string;
  readonly projectIds: ReadonlyArray<string>;
  readonly url: string;
  readonly secret: string;
  readonly originFilter?: ExternalMcpPushOriginFilter;
  readonly bindingId?: string | null;
}

export interface PushDestinationsShape {
  readonly create: (
    input: CreatePushDestinationInput,
  ) => Effect.Effect<ExternalMcpPushDestinationView, ExternalMcpError>;
  readonly list: (filter?: {
    readonly integrationId?: string;
  }) => Effect.Effect<ReadonlyArray<ExternalMcpPushDestinationView>, ExternalMcpError>;
  readonly get: (
    destinationId: string,
  ) => Effect.Effect<ExternalMcpPushDestinationView | null, ExternalMcpError>;
  readonly rotateSecret: (input: {
    readonly destinationId: string;
    readonly secret: string;
  }) => Effect.Effect<ExternalMcpPushDestinationView, ExternalMcpError>;
  /**
   * Routes an existing destination to a bot binding of its integration (BOT-110), or back to
   * the integration fallback with `null`. Same binding checks as `create`.
   */
  readonly setBinding: (input: {
    readonly destinationId: string;
    readonly bindingId: string | null;
  }) => Effect.Effect<ExternalMcpPushDestinationView, ExternalMcpError>;
  /** Deletes the row, its cursor and both secrets. Idempotent; true when a row existed. */
  readonly remove: (destinationId: string) => Effect.Effect<boolean, ExternalMcpError>;
}

export class PushDestinations extends ServiceMap.Service<PushDestinations, PushDestinationsShape>()(
  "synara/externalMcp/push/PushDestinations",
) {}

export interface PushDestinationsDeps {
  readonly secretStore: Pick<ServerSecretStoreShape, "set" | "remove">;
  readonly externalMcp: Pick<ExternalMcpServiceShape, "assertActive" | "assertProject">;
  readonly repository: Pick<
    ExternalMcpRepositoryShape,
    "getIntegrationById" | "listActiveProjects" | "listBotBindings"
  >;
  /** Raw `hostedWorkspaceUrl` setting; its https origin is the host allowlist. */
  readonly hostedWorkspaceUrl: Effect.Effect<string | undefined, unknown>;
  readonly now?: () => string;
  readonly makeId?: () => string;
}

const fail = (
  code: string,
  message: string,
  status: NonNullable<ExternalMcpError["status"]>,
  cause?: unknown,
) =>
  Effect.fail(
    new ExternalMcpError({ code, message, status, ...(cause === undefined ? {} : { cause }) }),
  );

/** Returns the normalized https URL, or null when it is not allowed for `allowedOrigin`. */
export function validatePushDestinationUrl(
  value: string,
  allowedOrigin: string | null,
): string | null {
  const trimmed = value.trim();
  if (!allowedOrigin || !trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) return null;
  return url.origin === allowedOrigin ? url.href : null;
}

const isValidSecret = (secret: string) =>
  secret.length >= MIN_SECRET_LENGTH &&
  secret.length <= MAX_SECRET_LENGTH &&
  // Visible ASCII only: no whitespace or control characters.
  /^[!-~]+$/.test(secret);

interface DestinationRow {
  readonly destinationId: string;
  readonly integrationId: string;
  readonly projectIdsJson: string;
  readonly originFilter: string;
  readonly status: string;
  readonly bindingId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

const toView = (row: DestinationRow): ExternalMcpPushDestinationView => {
  let projectIds: ReadonlyArray<string> = [];
  try {
    const parsed: unknown = JSON.parse(row.projectIdsJson);
    if (Array.isArray(parsed)) projectIds = parsed.filter((id) => typeof id === "string");
  } catch {
    projectIds = [];
  }
  return {
    destinationId: row.destinationId,
    integrationId: row.integrationId,
    projectIds,
    originFilter: PUSH_ORIGIN_FILTER_OWN_THREADS,
    status: row.status === "active" ? "active" : "needs-reconfigure",
    bindingId: row.bindingId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
};

const encode = (value: string) => new TextEncoder().encode(value);

export const makePushDestinations = (deps: PushDestinationsDeps) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const now = deps.now ?? (() => new Date().toISOString());
    const makeId = deps.makeId ?? (() => Crypto.randomUUID());

    const storageError = (cause: unknown) =>
      new ExternalMcpError({
        code: "repository_error",
        message: "Could not access push destinations.",
        status: 500,
        cause,
      });

    const selectRows = (where: { destinationId?: string; integrationId?: string }) =>
      sql<DestinationRow>`
        SELECT
          destination_id AS "destinationId",
          integration_id AS "integrationId",
          project_ids_json AS "projectIdsJson",
          origin_filter AS "originFilter",
          status,
          binding_id AS "bindingId",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM external_mcp_push_destinations
        WHERE ${
          where.destinationId !== undefined
            ? sql`destination_id = ${where.destinationId}`
            : where.integrationId !== undefined
              ? sql`integration_id = ${where.integrationId}`
              : sql`1 = 1`
        }
        ORDER BY created_at ASC, destination_id ASC
      `.pipe(Effect.mapError(storageError));

    const get: PushDestinationsShape["get"] = (destinationId) =>
      selectRows({ destinationId }).pipe(Effect.map((rows) => (rows[0] ? toView(rows[0]) : null)));

    const list: PushDestinationsShape["list"] = (filter) =>
      selectRows(
        filter?.integrationId !== undefined ? { integrationId: filter.integrationId } : {},
      ).pipe(Effect.map((rows) => rows.map(toView)));

    const resolveClient = (integrationId: string) =>
      Effect.gen(function* () {
        yield* deps.externalMcp.assertActive(integrationId);
        const integration = yield* deps.repository
          .getIntegrationById(integrationId)
          .pipe(Effect.mapError(storageError));
        if (!integration) {
          return yield* fail("integration_not_found", "The integration does not exist.", 404);
        }
        const allowedProjectIds: ReadonlySet<string> =
          integration.projectScope === "all"
            ? new Set(
                (yield* deps.repository
                  .listActiveProjects()
                  .pipe(Effect.mapError(storageError))).map((project) => project.id),
              )
            : new Set(integration.projectIds);
        return {
          integration,
          capabilities: new Set(integration.capabilities),
          allowedProjectIds,
        } satisfies ExternalMcpVerifiedClient;
      });

    const removeSecrets = (destinationId: string) =>
      Effect.all(
        [
          deps.secretStore.remove(pushUrlSecretName(destinationId)),
          deps.secretStore.remove(pushSigningSecretName(destinationId)),
        ],
        { discard: true },
      );

    /** A route must name a binding of the same integration whose project it covers. */
    const assertBindingRoute = (
      integrationId: string,
      projectIds: ReadonlyArray<string>,
      bindingId: string | null,
    ) =>
      Effect.gen(function* () {
        if (bindingId === null) return;
        const bindings = yield* deps.repository
          .listBotBindings(integrationId)
          .pipe(Effect.mapError(storageError));
        const binding = bindings.find((candidate) => candidate.bindingId === bindingId);
        // The binding must belong to this integration and its project must be covered,
        // otherwise the route could never deliver.
        if (!binding || binding.integrationId !== integrationId) {
          return yield* fail(
            "invalid_binding",
            "The binding does not belong to this integration.",
            400,
          );
        }
        if (!projectIds.includes(binding.projectId)) {
          return yield* fail(
            "invalid_binding",
            "The destination must cover the binding's project.",
            400,
          );
        }
      });

    const create: PushDestinationsShape["create"] = (input) =>
      Effect.gen(function* () {
        const originFilter = input.originFilter ?? PUSH_ORIGIN_FILTER_OWN_THREADS;
        if (originFilter !== PUSH_ORIGIN_FILTER_OWN_THREADS) {
          return yield* fail("invalid_origin_filter", "Unsupported origin filter.", 400);
        }
        const configured = yield* deps.hostedWorkspaceUrl.pipe(
          Effect.mapError(
            (cause) =>
              new ExternalMcpError({
                code: "settings_error",
                message: "Could not read the hosted workspace setting.",
                status: 500,
                cause,
              }),
          ),
        );
        const allowedOrigin = configured ? normalizeHostedWorkspaceOrigin(configured) : null;
        if (!allowedOrigin) {
          return yield* fail(
            "push_host_not_configured",
            "Configure the hosted workspace URL before adding a push destination.",
            409,
          );
        }
        const url = validatePushDestinationUrl(input.url, allowedOrigin);
        if (!url) {
          return yield* fail(
            "invalid_push_url",
            "The push URL must be https and on the hosted workspace host.",
            400,
          );
        }
        if (!isValidSecret(input.secret)) {
          return yield* fail("invalid_push_secret", "The signing secret is not valid.", 400);
        }
        const projectIds = [...new Set(input.projectIds.map((id) => id.trim()))];
        if (
          projectIds.length === 0 ||
          projectIds.length > MAX_PROJECT_IDS ||
          projectIds.some((id) => id.length === 0)
        ) {
          return yield* fail("invalid_projects", "Choose at least one project.", 400);
        }
        const client = yield* resolveClient(input.integrationId);
        for (const projectId of projectIds) {
          yield* deps.externalMcp.assertProject(client, projectId);
        }
        const bindingId = input.bindingId?.trim() || null;
        yield* assertBindingRoute(input.integrationId, projectIds, bindingId);

        const destinationId = makeId();
        const timestamp = now();
        const secretStoreError = (cause: unknown) =>
          new ExternalMcpError({
            code: "secret_store_error",
            message: "Could not store the push destination credentials.",
            status: 500,
            cause,
          });
        yield* Effect.gen(function* () {
          yield* deps.secretStore.set(pushUrlSecretName(destinationId), encode(url));
          yield* deps.secretStore.set(pushSigningSecretName(destinationId), encode(input.secret));
        }).pipe(
          Effect.mapError(secretStoreError),
          Effect.tapError(() => removeSecrets(destinationId).pipe(Effect.ignore)),
        );
        yield* sql
          .withTransaction(
            Effect.gen(function* () {
              yield* sql`INSERT INTO external_mcp_push_destinations (destination_id,
                  integration_id, project_ids_json, origin_filter, status, created_at,
                  updated_at, secret_ref, binding_id)
                VALUES (${destinationId}, ${input.integrationId}, ${JSON.stringify(projectIds)},
                  ${originFilter}, 'active', ${timestamp}, ${timestamp},
                  ${pushSecretRef(destinationId)}, ${bindingId})`;
              yield* sql`INSERT INTO orchestration_consumer_state (consumer_name,
                  last_acked_sequence, created_at, updated_at)
                SELECT ${pushCursorConsumerName(destinationId)}, COALESCE(MAX(sequence), 0),
                  ${timestamp}, ${timestamp}
                FROM orchestration_events
                WHERE true
                ON CONFLICT (consumer_name) DO NOTHING`;
            }),
          )
          .pipe(
            Effect.mapError(storageError),
            Effect.tapError(() => removeSecrets(destinationId).pipe(Effect.ignore)),
          );
        const created = yield* get(destinationId);
        if (!created) return yield* Effect.fail(storageError("destination row missing"));
        return created;
      });

    const rotateSecret: PushDestinationsShape["rotateSecret"] = (input) =>
      Effect.gen(function* () {
        if (!isValidSecret(input.secret)) {
          return yield* fail("invalid_push_secret", "The signing secret is not valid.", 400);
        }
        const existing = yield* get(input.destinationId);
        if (!existing) {
          return yield* fail("destination_not_found", "The push destination does not exist.", 404);
        }
        yield* deps.secretStore
          .set(pushSigningSecretName(input.destinationId), encode(input.secret))
          .pipe(
            Effect.mapError(
              (cause) =>
                new ExternalMcpError({
                  code: "secret_store_error",
                  message: "Could not store the push destination credentials.",
                  status: 500,
                  cause,
                }),
            ),
          );
        // A fresh secret is the owner's reconfiguration: resume a destination the sender paused
        // as `needs-reconfigure` (BOT-67). If the workspace still refuses it, the sender pauses again.
        yield* sql`UPDATE external_mcp_push_destinations
          SET status = 'active', updated_at = ${now()}
          WHERE destination_id = ${input.destinationId}`.pipe(Effect.mapError(storageError));
        const rotated = yield* get(input.destinationId);
        if (!rotated) {
          return yield* fail("destination_not_found", "The push destination does not exist.", 404);
        }
        return rotated;
      });

    const setBinding: PushDestinationsShape["setBinding"] = (input) =>
      Effect.gen(function* () {
        const existing = yield* get(input.destinationId);
        if (!existing) {
          return yield* fail("destination_not_found", "The push destination does not exist.", 404);
        }
        const bindingId = input.bindingId?.trim() || null;
        yield* resolveClient(existing.integrationId);
        yield* assertBindingRoute(existing.integrationId, existing.projectIds, bindingId);
        yield* sql`UPDATE external_mcp_push_destinations
          SET binding_id = ${bindingId}, updated_at = ${now()}
          WHERE destination_id = ${input.destinationId}`.pipe(Effect.mapError(storageError));
        const updated = yield* get(input.destinationId);
        if (!updated) {
          return yield* fail("destination_not_found", "The push destination does not exist.", 404);
        }
        return updated;
      });

    const remove: PushDestinationsShape["remove"] = (destinationId) =>
      Effect.gen(function* () {
        const existed = yield* sql
          .withTransaction(
            Effect.gen(function* () {
              const rows = yield* sql<{ readonly destinationId: string }>`
                DELETE FROM external_mcp_push_destinations
                WHERE destination_id = ${destinationId}
                RETURNING destination_id AS "destinationId"`;
              yield* sql`DELETE FROM orchestration_consumer_state
                WHERE consumer_name = ${pushCursorConsumerName(destinationId)}`;
              return rows.length > 0;
            }),
          )
          .pipe(Effect.mapError(storageError));
        // Always attempt secret removal so a retry after a partial failure cleans up.
        yield* removeSecrets(destinationId).pipe(
          Effect.mapError(
            (cause) =>
              new ExternalMcpError({
                code: "secret_store_error",
                message: "Could not remove the push destination credentials.",
                status: 500,
                cause,
              }),
          ),
        );
        return existed;
      });

    return { create, list, get, rotateSecret, setBinding, remove } satisfies PushDestinationsShape;
  });

export interface PushDestinationCascadeResult {
  /** Deliveries moved from pending/sending/received to `canceled`. */
  readonly canceledDeliveries: number;
  /** Destinations whose row, cursor and secrets were removed. */
  readonly removedDestinations: number;
  /** Destinations kept because their secrets could not be removed; retried on boot. */
  readonly retainedDestinations: number;
}

const cascadeRemoveDestinations = (
  secretStore: Pick<ServerSecretStoreShape, "remove">,
  select: { readonly integrationId: string } | { readonly revokedOnly: true },
  now: () => string,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const destinationIds = (yield* "integrationId" in select
      ? sql<{ readonly destinationId: string }>`
          SELECT destination_id AS "destinationId" FROM external_mcp_push_destinations
          WHERE integration_id = ${select.integrationId}
          ORDER BY destination_id ASC`
      : sql<{ readonly destinationId: string }>`
          SELECT d.destination_id AS "destinationId" FROM external_mcp_push_destinations d
          WHERE NOT EXISTS (
            SELECT 1 FROM external_mcp_integrations i
            WHERE i.integration_id = d.integration_id AND i.revoked_at IS NULL
          )
          ORDER BY d.destination_id ASC`).map((row) => row.destinationId);

    // Stop delivery first, so nothing is sent even when a secret removal fails below.
    let canceledDeliveries = 0;
    for (const destinationId of destinationIds) {
      canceledDeliveries += yield* cancelPendingForDestination(destinationId, now());
    }

    let removedDestinations = 0;
    let retainedDestinations = 0;
    for (const destinationId of destinationIds) {
      // Secrets go before the row: the row is the only record that a retry is needed.
      const secretsRemoved = yield* Effect.all(
        [
          secretStore.remove(pushUrlSecretName(destinationId)),
          secretStore.remove(pushSigningSecretName(destinationId)),
        ],
        { discard: true },
      ).pipe(
        Effect.as(true),
        Effect.catch(() =>
          // Log the id only: never the URL, the secret or the store error text.
          Effect.logWarning("external MCP push destination secrets not removed; retry on boot", {
            destinationId,
          }).pipe(Effect.as(false)),
        ),
      );
      if (!secretsRemoved) {
        retainedDestinations += 1;
        continue;
      }
      yield* sql.withTransaction(
        Effect.gen(function* () {
          // Cancel again inside the transaction to catch anything enqueued meanwhile.
          canceledDeliveries += yield* cancelPendingForDestination(destinationId, now());
          yield* sql`DELETE FROM external_mcp_push_destinations
            WHERE destination_id = ${destinationId}`;
          yield* sql`DELETE FROM orchestration_consumer_state
            WHERE consumer_name = ${pushCursorConsumerName(destinationId)}`;
        }),
      );
      removedDestinations += 1;
    }
    return {
      canceledDeliveries,
      removedDestinations,
      retainedDestinations,
    } satisfies PushDestinationCascadeResult;
  });

/**
 * Revocation cascade (BOT-48): cancels the non-terminal deliveries of every destination of
 * the integration, then removes each destination's secrets, row and cursor. Idempotent. A
 * destination whose secrets cannot be removed keeps its row (delivery stays canceled and
 * enqueue refuses it) so `sweepRevokedPushDestinations` retries it on boot.
 */
export const removeDestinationsForIntegration = (
  secretStore: Pick<ServerSecretStoreShape, "remove">,
  integrationId: string,
  now: () => string = () => new Date().toISOString(),
) => cascadeRemoveDestinations(secretStore, { integrationId }, now);

/**
 * Boot retry for the revocation cascade: removes destinations whose integration is revoked
 * or gone, together with their secrets, cursor and non-terminal deliveries.
 */
export const sweepRevokedPushDestinations = (
  secretStore: Pick<ServerSecretStoreShape, "remove">,
  now: () => string = () => new Date().toISOString(),
) => cascadeRemoveDestinations(secretStore, { revokedOnly: true }, now);

export const PushDestinationsLive = Layer.effect(
  PushDestinations,
  Effect.gen(function* () {
    const secretStore = yield* ServerSecretStore;
    const externalMcp = yield* ExternalMcpService;
    const repository = yield* ExternalMcpRepository;
    const settings = yield* ServerSettingsService;
    return yield* makePushDestinations({
      secretStore,
      externalMcp,
      repository,
      hostedWorkspaceUrl: settings.getSettings.pipe(
        Effect.map((value) => value.hostedWorkspaceUrl),
      ),
    });
  }),
);
