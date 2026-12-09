/**
 * External MCP push wiring (BOT-49): runs the consumer (BOT-42) and the sender (BOT-44..46)
 * as fibers owned by the server scope, behind the external inbound gate.
 *
 * - Gate: `isExternalInboundEnabled` (the predicate the `/mcp/external` route uses). With a
 *   `publicUrl` or a non-loopback host nothing starts, so nothing is ever enqueued or sent.
 * - Destinations: every tick first checks whether any destination exists. Without one the
 *   consumer does not run (no cursor reads, no enqueue); it starts on the first tick after a
 *   destination is created and stops on the first tick after the last one is removed. Paused
 *   (`needs-reconfigure`) destinations keep consuming (BOT-43); only `active` ones are sent to.
 * - Sending: per destination, one claimed item at a time (lease, BOT-40), so a destination
 *   that pauses or defers mid-pass never strands claimed rows. Destinations run concurrently;
 *   the sender's single-flight and breaker (BOT-46) still hold per destination.
 * - Outbox upkeep: leases are reclaimed once at boot and then periodically; TTL expiry and
 *   terminal purge run on their own loop (BOT-41).
 * - Shutdown: closing the scope interrupts every fiber. A row caught in `sending` keeps its
 *   lease and returns to `pending` through the reclaim at the next boot; it is never marked
 *   failed here.
 *
 * Logs carry counts and ids only, never URLs, secrets or envelopes.
 */
import { Cause, Duration, Effect, Layer, ServiceMap } from "effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { ServerConfig } from "../../config";
import { ExternalMcpError } from "../Services/ExternalMcpService";
import { isExternalInboundEnabled } from "../inboundGate";
import { PushConsumer } from "./pushConsumer";
import { PushOutbox } from "./pushOutbox";
import { PushSender } from "./pushSender";

/** Period of the consume + send loop. */
export const PUSH_WIRING_TICK_MS = 2_000;
/** Items sent per destination in one tick; the rest waits for the next tick. */
export const PUSH_WIRING_MAX_SENDS_PER_DESTINATION = 50;

export interface ExternalMcpPushStatus {
  /** The inbound gate is open (loopback-only, no `publicUrl`). */
  readonly enabled: boolean;
  /** The background loop fiber is alive. */
  readonly running: boolean;
  /** The last tick found a destination and ran the consumer. */
  readonly consumerActive: boolean;
}

export type ExternalMcpPushTickResult =
  | { readonly outcome: "disabled" }
  | { readonly outcome: "no-destination" }
  | { readonly outcome: "ran"; readonly enqueued: number; readonly sent: number };

export interface ExternalMcpPushShape {
  readonly status: Effect.Effect<ExternalMcpPushStatus>;
  /** One consume + send pass; the background loop calls it every tick. */
  readonly tick: Effect.Effect<ExternalMcpPushTickResult, ExternalMcpError>;
}

export class ExternalMcpPush extends ServiceMap.Service<ExternalMcpPush, ExternalMcpPushShape>()(
  "synara/externalMcp/push/ExternalMcpPush",
) {}

export interface ExternalMcpPushOptions {
  readonly tickIntervalMs?: number;
  readonly maxSendsPerDestination?: number;
}

export const makeExternalMcpPush = (options: ExternalMcpPushOptions = {}) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig;
    if (!isExternalInboundEnabled(config)) {
      yield* Effect.logInfo(
        "external MCP push is off: the server is not loopback-only or has a public URL",
      );
      return {
        status: Effect.succeed({ enabled: false, running: false, consumerActive: false }),
        tick: Effect.succeed({ outcome: "disabled" } as const),
      } satisfies ExternalMcpPushShape;
    }

    const sql = yield* SqlClient.SqlClient;
    const outbox = yield* PushOutbox;
    const consumer = yield* PushConsumer;
    const sender = yield* PushSender;
    const tickIntervalMs = Math.max(1, options.tickIntervalMs ?? PUSH_WIRING_TICK_MS);
    const maxSends = Math.max(
      1,
      options.maxSendsPerDestination ?? PUSH_WIRING_MAX_SENDS_PER_DESTINATION,
    );

    let running = false;
    let consumerActive = false;

    const hasDestination = sql<{ readonly present: number }>`
      SELECT 1 AS present FROM external_mcp_push_destinations LIMIT 1`.pipe(
      Effect.map((rows) => rows.length > 0),
      Effect.mapError(
        (cause) =>
          new ExternalMcpError({
            code: "repository_error",
            message: "Could not read push destinations.",
            status: 500,
            cause,
          }),
      ),
    );

    const sendDestination = (destinationId: string) =>
      Effect.gen(function* () {
        let sent = 0;
        while (sent < maxSends) {
          const [item] = yield* outbox.claimBatch(destinationId, 1);
          if (!item) break;
          const result = yield* sender.send({
            deliveryId: item.deliveryId,
            destinationId,
            envelopeJson: JSON.stringify(item.envelope),
          });
          sent += 1;
          // Paused or held back: stop this destination until the next tick.
          if (result.outcome === "deferred" || result.outcome === "needs-reconfigure") break;
        }
        return sent;
      });

    const tick: ExternalMcpPushShape["tick"] = Effect.gen(function* () {
      if (!(yield* hasDestination)) {
        if (consumerActive) yield* Effect.logInfo("external MCP push consumer stopped");
        consumerActive = false;
        return { outcome: "no-destination" } as const;
      }
      if (!consumerActive) yield* Effect.logInfo("external MCP push consumer started");
      consumerActive = true;
      const enqueued = yield* consumer.drainAll;
      const destinationIds = yield* consumer.sendableDestinationIds;
      const sentPerDestination = yield* Effect.forEach(destinationIds, sendDestination, {
        concurrency: "unbounded",
      });
      yield* consumer.inspectOutboxHealth;
      return {
        outcome: "ran",
        enqueued,
        sent: sentPerDestination.reduce((total, count) => total + count, 0),
      } as const;
    });

    // Rows left in `sending` by a previous process go back to `pending` before anything runs.
    yield* outbox.reclaimExpiredLeases.pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("external MCP push boot lease reclaim failed", {
          cause: Cause.pretty(cause),
        }),
      ),
    );
    yield* outbox.startLeaseReclaimer;
    yield* outbox.startMaintenance;

    running = true;
    // Added before the fork, so it runs after the scope has interrupted the loop.
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        running = false;
        consumerActive = false;
      }),
    );
    yield* Effect.forkScoped(
      Effect.sleep(Duration.millis(tickIntervalMs)).pipe(
        Effect.andThen(
          tick.pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("external MCP push tick failed", { cause: Cause.pretty(cause) }),
            ),
          ),
        ),
        Effect.forever,
      ),
    );

    return {
      status: Effect.sync(() => ({ enabled: true, running, consumerActive })),
      tick,
    } satisfies ExternalMcpPushShape;
  });

export const ExternalMcpPushLive = Layer.effect(ExternalMcpPush, makeExternalMcpPush());
