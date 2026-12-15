/**
 * providerRuntimeEventPump - Supervised adapter runtime-event ingestion.
 *
 * Owns retry, restart, and health tracking at the ProviderAdapter.streamEvents
 * seam. An event is retried in place until its canonical processing succeeds,
 * so transient persistence failures cannot consume and lose terminal events.
 * Server shutdown gives failed writes a deadline to release adapter backpressure.
 *
 * @module providerRuntimeEventPump
 */
import type { ProviderKind, ProviderRuntimeEvent, ThreadId } from "@synara/contracts";
import { Cause, Effect, Stream } from "effect";
import * as Semaphore from "effect/Semaphore";
import { reportReliabilityIssue } from "../reliability";
import { scrubSecretsInJson, type SecretValueRegistryShape } from "../secrets/secretValueRegistry";

import { normalizeOptionalRuntimeDetail } from "./providerRuntimeEventDetail.ts";
import type {
  ProviderRuntimeEventPumpHealth,
  ProviderRuntimeEventPumpStatus,
} from "./Services/ProviderService.ts";
import {
  compatibleAssistantText,
  isBatchableAssistantText,
  PROVIDER_RUNTIME_TEXT_BATCH_MAX_BYTES,
  PROVIDER_RUNTIME_TEXT_BATCH_MAX_EVENTS,
  PROVIDER_RUNTIME_TEXT_BATCH_WINDOW_MS,
} from "./providerRuntimeTextBatch.ts";

const DEFAULT_RETRY_BASE_DELAY_MS = 25;
const DEFAULT_RETRY_MAX_DELAY_MS = 2_000;
// "Degraded" exists to say the pump may be missing events. After this many
// consecutive successfully processed events since the last quarantine, that
// claim is no longer supported by evidence, and staying degraded forever has
// a real cost: reconciliation refuses to settle stale turns for a provider
// whose pump is not healthy. Heal, and keep the lastQuarantined* fields as
// the durable forensic record.
const DEFAULT_DEGRADED_HEAL_AFTER_SUCCESSES = 100;

const DELTA_COALESCE_MS_PER_THREAD = 10;
const MAX_DELTA_COALESCE_WINDOW_FACTOR = 5;
// Keeps a merged delta well under the per-event ingress budget.
const MAX_COALESCED_DELTA_CHARS = 64 * 1024;
const MAX_EVENT_BATCH_WORK_MS = 8;

type ContentDeltaEvent = Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }>;

function nativeChildThreadId(event: ProviderRuntimeEvent): string | undefined {
  const refs = event.providerRefs;
  return refs?.providerParentThreadId !== undefined &&
    refs.providerThreadId !== refs.providerParentThreadId
    ? refs.providerThreadId
    : undefined;
}

function canAppendDelta(target: ContentDeltaEvent, next: ContentDeltaEvent): boolean {
  return (
    target.payload.delta.length + next.payload.delta.length <= MAX_COALESCED_DELTA_CHARS &&
    target.provider === next.provider &&
    target.providerInstanceId === next.providerInstanceId &&
    target.lifecycleGeneration === next.lifecycleGeneration &&
    target.turnId === next.turnId &&
    target.parentTurnId === next.parentTurnId &&
    target.providerRefs?.providerThreadId === next.providerRefs?.providerThreadId &&
    target.providerRefs?.providerParentThreadId === next.providerRefs?.providerParentThreadId &&
    target.providerRefs?.parentProviderTurnId === next.providerRefs?.parentProviderTurnId &&
    target.itemId === next.itemId &&
    target.payload.streamKind === next.payload.streamKind &&
    target.payload.contentIndex === next.payload.contentIndex &&
    target.payload.summaryIndex === next.payload.summaryIndex
  );
}

type SecretScrubber = Pick<SecretValueRegistryShape, "scrubKnownSecrets" | "endsWithSecretPrefix">;

/** Masks known secret values in the provider-authored parts of an event (#267). */
export function scrubRuntimeEventSecrets(
  event: ProviderRuntimeEvent,
  scrub: (text: string) => string,
): ProviderRuntimeEvent {
  const payload = scrubSecretsInJson(event.payload, scrub);
  const raw = event.raw === undefined ? undefined : scrubSecretsInJson(event.raw, scrub);
  if (payload === event.payload && raw === event.raw) return event;
  return { ...event, payload, ...(raw === undefined ? {} : { raw }) } as ProviderRuntimeEvent;
}

/**
 * Scrubs known secrets from adapter output before it is journaled, logged or
 * published, so a value never reaches SQLite or the event logs (#267). A delta
 * ending with the start of a known value is held and merged into the next
 * delta of its stream, so a value split across deltas is masked too. Any
 * other event of that thread, and the end of the stream, releases it first,
 * preserving per-thread order. Text without a secret prefix is not delayed.
 */
export function scrubRuntimeEventStreamSecrets<E, R>(
  stream: Stream.Stream<ProviderRuntimeEvent, E, R>,
  secrets: SecretScrubber,
): Stream.Stream<ProviderRuntimeEvent, E, R> {
  return stream.pipe(
    Stream.mapAccum(
      () => new Map<string, ContentDeltaEvent>(),
      (held, incoming) => {
        let event = scrubRuntimeEventSecrets(incoming, secrets.scrubKnownSecrets);
        const pending = held.get(event.threadId);
        if (pending !== undefined) held.delete(event.threadId);
        if (event.type !== "content.delta") {
          return [held, pending === undefined ? [event] : [pending, event]] as const;
        }
        const out: Array<ProviderRuntimeEvent> = [];
        if (pending !== undefined && canAppendDelta(pending, event)) {
          // raw described one native chunk and may hold half a value; drop it.
          const { raw: _raw, ...merged } = pending;
          event = {
            ...merged,
            payload: {
              ...pending.payload,
              delta: secrets.scrubKnownSecrets(pending.payload.delta + event.payload.delta),
            },
          };
        } else if (pending !== undefined) {
          out.push(pending);
        }
        if (secrets.endsWithSecretPrefix(event.payload.delta)) held.set(event.threadId, event);
        else out.push(event);
        return [held, out] as const;
      },
      { onHalt: (held) => [...held.values()] },
    ),
  );
}

/**
 * Merges content deltas that are already queued together. Every delta costs a
 * journal write, an ingestion pass, and an engine transaction, so many agents
 * streaming at once saturated the event loop and timed out the WebSocket
 * pings. A delta is folded only into the previous event of its own conversation,
 * so per-conversation order is unchanged. Native children keep the parent's
 * canonical threadId, so their provider route identifies the conversation.
 * Without a coalesce window, a consumer that keeps up sees batches of one
 * and nothing is merged.
 */
export function coalesceQueuedContentDeltas(
  events: ReadonlyArray<ProviderRuntimeEvent>,
): Array<ProviderRuntimeEvent> {
  const out: Array<ProviderRuntimeEvent> = [];
  const lastIndexByThread = new Map<string, Map<string | undefined, number>>();
  for (const event of events) {
    const childId = nativeChildThreadId(event);
    // Parent lifecycle/output and nested collaboration can affect the whole family.
    const familyFence =
      (childId === undefined &&
        (event.type !== "content.delta" ||
          event.payload.streamKind === "command_output" ||
          event.payload.streamKind === "file_change_output")) ||
      ((event.type === "item.started" ||
        event.type === "item.updated" ||
        event.type === "item.completed") &&
        event.payload.itemType === "collab_agent_tool_call");
    if (familyFence) lastIndexByThread.delete(event.threadId);
    let threadIndexes = lastIndexByThread.get(event.threadId);
    if (!threadIndexes) {
      threadIndexes = new Map();
      lastIndexByThread.set(event.threadId, threadIndexes);
    }
    const lastIndex = threadIndexes.get(childId);
    const last = lastIndex === undefined ? undefined : out[lastIndex];
    if (
      lastIndex !== undefined &&
      last?.type === "content.delta" &&
      event.type === "content.delta" &&
      canAppendDelta(last, event)
    ) {
      // raw described only the first native chunk; drop it rather than mislabel the merged text.
      const { raw: _raw, ...merged } = last;
      out[lastIndex] = {
        ...merged,
        payload: { ...last.payload, delta: last.payload.delta + event.payload.delta },
      };
      continue;
    }
    threadIndexes.set(childId, out.length);
    out.push(event);
  }
  return out;
}

export interface ProviderRuntimeEventPumpOptions<R> {
  readonly provider: ProviderKind;
  readonly stream: Stream.Stream<ProviderRuntimeEvent>;
  readonly processEvent: (event: ProviderRuntimeEvent) => Effect.Effect<void, unknown, R>;
  readonly updateHealth: (health: ProviderRuntimeEventPumpHealth) => void;
  readonly isPermanentFailure?: (cause: Cause.Cause<unknown>) => boolean;
  readonly quarantineEvent?: (
    event: ProviderRuntimeEvent,
    cause: string,
  ) => Effect.Effect<void, unknown, R>;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  /** Monotonic deadline set by the server when it starts shutting down. */
  readonly shutdownRetryDeadline?: () => number | undefined;
  readonly degradedHealAfterSuccesses?: number;
  /**
   * After a batch that carried content deltas, wait at least this long (more
   * when many threads stream at once) before taking the next one so deltas
   * arriving meanwhile merge. 0 merges only what is already queued.
   */
  readonly deltaCoalesceWindowMs?: number;
  /** Only for an adapter declaring fresh-ids-once delivery, before durable acceptance. */
  readonly batchAssistantText?: boolean;
  /** Session owner flushes admitted text before retiring its lifecycle generation. */
  readonly onTextBatchFlusher?: (
    flush: ((threadId?: ThreadId) => Effect.Effect<void, never, R>) | undefined,
  ) => void;
}

export function makeProviderRuntimeEventPumpHealthRegistry(
  providers: ReadonlyArray<ProviderKind>,
): {
  readonly update: (health: ProviderRuntimeEventPumpHealth) => void;
  readonly snapshot: () => ReadonlyArray<ProviderRuntimeEventPumpHealth>;
} {
  const healthByProvider = new Map<ProviderKind, ProviderRuntimeEventPumpHealth>(
    providers.map((provider) => [
      provider,
      {
        provider,
        status: "starting",
        consecutiveFailures: 0,
        updatedAt: new Date().toISOString(),
      },
    ]),
  );

  return {
    update: (health) => {
      healthByProvider.set(health.provider, health);
    },
    snapshot: () =>
      providers.map((provider) => {
        const current = healthByProvider.get(provider);
        if (!current) {
          throw new Error(`Missing runtime-event pump health for provider '${provider}'.`);
        }
        return current;
      }),
  };
}

function retryDelayMs(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  const exponent = Math.min(8, Math.max(0, attempt - 1));
  return Math.min(maxDelayMs, baseDelayMs * 2 ** exponent);
}

function shouldLogRetry(attempt: number): boolean {
  return attempt === 1 || (attempt & (attempt - 1)) === 0;
}

function health(input: {
  readonly provider: ProviderKind;
  readonly status: ProviderRuntimeEventPumpStatus;
  readonly consecutiveFailures: number;
  readonly lastEventAt?: string;
  readonly lastError?: string;
  readonly quarantinedEvents?: number;
  readonly lastQuarantinedEventId?: string;
  readonly lastQuarantinedAt?: string;
}): ProviderRuntimeEventPumpHealth {
  return {
    provider: input.provider,
    status: input.status,
    consecutiveFailures: input.consecutiveFailures,
    updatedAt: new Date().toISOString(),
    ...(input.lastEventAt !== undefined ? { lastEventAt: input.lastEventAt } : {}),
    ...(input.lastError !== undefined ? { lastError: input.lastError } : {}),
    ...(input.quarantinedEvents !== undefined
      ? { quarantinedEvents: input.quarantinedEvents }
      : {}),
    ...(input.lastQuarantinedEventId !== undefined
      ? { lastQuarantinedEventId: input.lastQuarantinedEventId }
      : {}),
    ...(input.lastQuarantinedAt !== undefined
      ? { lastQuarantinedAt: input.lastQuarantinedAt }
      : {}),
  };
}

/**
 * Consume one Adapter stream forever.
 *
 * Per-event failures retry the same event before another queue item is taken.
 * Unexpected stream completion/defect restarts the subscription after backoff.
 * Scope interruption remains the only way this Effect completes.
 */
export function runProviderRuntimeEventPump<R>(
  options: ProviderRuntimeEventPumpOptions<R>,
): Effect.Effect<void, never, R> {
  const retryBaseDelayMs = Math.max(
    1,
    Math.floor(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS),
  );
  const retryMaxDelayMs = Math.max(
    retryBaseDelayMs,
    Math.floor(options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS),
  );
  const degradedHealAfterSuccesses = Math.max(
    1,
    Math.floor(options.degradedHealAfterSuccesses ?? DEFAULT_DEGRADED_HEAL_AFTER_SUCCESSES),
  );
  let lastEventAt: string | undefined;
  let quarantinedEvents = 0;
  let successesSinceQuarantine = 0;
  let lastQuarantinedEventId: string | undefined;
  let lastQuarantinedAt: string | undefined;

  /** Returns true when this success flipped the pump from degraded to healed. */
  const noteSuccessAndMaybeHeal = (): boolean => {
    if (quarantinedEvents === 0) return false;
    successesSinceQuarantine += 1;
    if (successesSinceQuarantine < degradedHealAfterSuccesses) return false;
    quarantinedEvents = 0;
    successesSinceQuarantine = 0;
    return true;
  };

  const setHealth = (
    status: ProviderRuntimeEventPumpStatus,
    consecutiveFailures: number,
    lastError?: string,
  ) =>
    Effect.sync(() =>
      options.updateHealth(
        health({
          provider: options.provider,
          status,
          consecutiveFailures,
          ...(lastEventAt !== undefined ? { lastEventAt } : {}),
          ...(lastError !== undefined ? { lastError } : {}),
          quarantinedEvents,
          ...(lastQuarantinedEventId !== undefined ? { lastQuarantinedEventId } : {}),
          ...(lastQuarantinedAt !== undefined ? { lastQuarantinedAt } : {}),
        }),
      ),
    );

  // End the subscription if a failed write outlives shutdown's grace period.
  // That releases publishers blocked on a full adapter event buffer.
  const waitBeforePersistenceRetry = (event: ProviderRuntimeEvent, delayMs: number) =>
    Effect.suspend(() => {
      const deadline = options.shutdownRetryDeadline?.();
      if (deadline === undefined) return Effect.sleep(delayMs);
      const remainingMs = deadline - performance.now();
      if (remainingMs > 0) return Effect.sleep(Math.min(delayMs, remainingMs));
      return Effect.logWarning("provider.runtime_event_pump.shutdown_retry_exhausted", {
        provider: options.provider,
        eventId: event.eventId,
        eventType: event.type,
      }).pipe(Effect.andThen(Effect.interrupt));
    });

  const persistQuarantineReliably = (
    event: ProviderRuntimeEvent,
    detail: string,
    attempt = 1,
  ): Effect.Effect<void, never, R> =>
    Effect.suspend(() => {
      if (!options.quarantineEvent) {
        return Effect.void;
      }
      return options.quarantineEvent(event, detail).pipe(
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const delayMs = retryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
          const quarantineDetail = Cause.pretty(cause);
          return setHealth("recovering", attempt, quarantineDetail).pipe(
            Effect.andThen(
              Effect.logWarning("provider.runtime_event_pump.retrying_quarantine", {
                provider: options.provider,
                eventId: event.eventId,
                eventType: event.type,
                attempt,
                delayMs,
                cause: quarantineDetail,
              }),
            ),
            Effect.andThen(waitBeforePersistenceRetry(event, delayMs)),
            Effect.andThen(persistQuarantineReliably(event, detail, attempt + 1)),
          );
        }),
      );
    });

  const processEventReliably = (
    rawEvent: ProviderRuntimeEvent,
    attempt = 1,
  ): Effect.Effect<void, never, R> =>
    Effect.suspend(() => {
      const event = normalizeOptionalRuntimeDetail(rawEvent);
      return options.processEvent(event).pipe(
        Effect.tap(() =>
          Effect.suspend(() => {
            lastEventAt = event.createdAt;
            const healed = noteSuccessAndMaybeHeal();
            return (
              healed
                ? Effect.logInfo("provider.runtime_event_pump.recovered_from_degraded", {
                    provider: options.provider,
                    consecutiveSuccesses: degradedHealAfterSuccesses,
                  })
                : Effect.void
            ).pipe(Effect.andThen(setHealth(quarantinedEvents > 0 ? "degraded" : "healthy", 0)));
          }),
        ),
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }

          const detail = Cause.pretty(cause);
          if (options.isPermanentFailure?.(cause) === true) {
            return persistQuarantineReliably(event, detail).pipe(
              Effect.andThen(
                Effect.sync(() => {
                  reportReliabilityIssue("provider.event_quarantined");
                  quarantinedEvents += 1;
                  successesSinceQuarantine = 0;
                  lastQuarantinedEventId = event.eventId;
                  lastQuarantinedAt = new Date().toISOString();
                }),
              ),
              Effect.andThen(
                Effect.logError("provider.runtime_event_pump.quarantined_event", {
                  provider: options.provider,
                  eventId: event.eventId,
                  eventType: event.type,
                  threadId: event.threadId,
                  turnId: event.turnId,
                  cause: detail,
                }),
              ),
              Effect.andThen(setHealth("degraded", 0, detail)),
            );
          }

          const delayMs = retryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
          if (attempt === 1) reportReliabilityIssue("provider.event_retry");
          const retryLog = shouldLogRetry(attempt)
            ? Effect.logWarning("provider.runtime_event_pump.retrying_event", {
                provider: options.provider,
                eventId: event.eventId,
                eventType: event.type,
                threadId: event.threadId,
                turnId: event.turnId,
                attempt,
                delayMs,
                cause: detail,
              })
            : Effect.void;
          return setHealth("recovering", attempt, detail).pipe(
            Effect.andThen(retryLog),
            Effect.andThen(waitBeforePersistenceRetry(event, delayMs)),
            Effect.andThen(processEventReliably(event, attempt + 1)),
          );
        }),
      );
    });

  const deltaCoalesceWindowMs = Math.max(0, options.deltaCoalesceWindowMs ?? 0);
  const sleepForDeltaCoalescing = (events: ReadonlyArray<ProviderRuntimeEvent>) => {
    if (deltaCoalesceWindowMs === 0) return Effect.void;
    const streamingThreads = new Map<string, Set<string | undefined>>();
    let streamingThreadCount = 0;
    for (const event of events) {
      if (event.type !== "content.delta") continue;
      let childIds = streamingThreads.get(event.threadId);
      if (!childIds) {
        childIds = new Set();
        streamingThreads.set(event.threadId, childIds);
      }
      const childId = nativeChildThreadId(event);
      if (!childIds.has(childId)) {
        childIds.add(childId);
        streamingThreadCount += 1;
      }
    }
    if (streamingThreadCount === 0) return Effect.void;
    // Downstream ingestion pays a few ms per merged delta, so the window grows
    // with the number of streaming threads to keep that work bounded.
    // ponytail: fixed per-thread budget; measure ingestion cost if it drifts.
    return Effect.sleep(
      Math.min(
        deltaCoalesceWindowMs * MAX_DELTA_COALESCE_WINDOW_FACTOR,
        Math.max(deltaCoalesceWindowMs, streamingThreadCount * DELTA_COALESCE_MS_PER_THREAD),
      ),
    );
  };
  const runStreamOnce = () => {
    if (options.batchAssistantText !== true) {
      return Effect.suspend(() => {
        let sliceStartedAt = performance.now();
        return Stream.runForEachArray(options.stream, (events) =>
          Effect.gen(function* () {
            for (const event of coalesceQueuedContentDeltas(events)) {
              yield* processEventReliably(event);
              if (performance.now() - sliceStartedAt >= MAX_EVENT_BATCH_WORK_MS) {
                // Effect's operation-count yield does not bound synchronous work or admit IO timers.
                yield* Effect.sleep(0);
                sliceStartedAt = performance.now();
              }
            }
            yield* sleepForDeltaCoalescing(events);
          }),
        );
      });
    }
    return Effect.scoped(
      Effect.gen(function* () {
        const lock = yield* Semaphore.make(1);
        let pending: Extract<ProviderRuntimeEvent, { readonly type: "content.delta" }> | undefined;
        let previous: typeof pending;
        let leading = false;
        let pendingBytes = 0;
        let pendingCount = 0;
        let timerGeneration = 0;

        // Called under the lock. The exact envelope stays pending across uncertain
        // commits; retry never consumes new input or changes its identity/content.
        const flush = Effect.suspend(() => {
          const current = pending;
          if (current === undefined) return Effect.void;
          return processEventReliably(current).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                // Retain only the last envelope for continuity, never the reply text.
                previous = { ...current, payload: { ...current.payload, delta: "" } };
                pending = undefined;
                pendingBytes = 0;
                pendingCount = 0;
                timerGeneration += 1;
              }),
            ),
          );
        });
        options.onTextBatchFlusher?.((threadId) =>
          lock.withPermits(1)(
            Effect.suspend(() =>
              threadId === undefined || pending?.threadId === threadId ? flush : Effect.void,
            ),
          ),
        );
        const accept = (event: ProviderRuntimeEvent, endOfChunk: boolean) =>
          Effect.uninterruptible(
            lock.withPermits(1)(
              Effect.gen(function* () {
                const bytes =
                  event.type === "content.delta" ? Buffer.byteLength(event.payload.delta) : 0;
                if (
                  pending !== undefined &&
                  compatibleAssistantText(pending, event) &&
                  pendingBytes + bytes <= PROVIDER_RUNTIME_TEXT_BATCH_MAX_BYTES &&
                  pendingCount < PROVIDER_RUNTIME_TEXT_BATCH_MAX_EVENTS
                ) {
                  pending = {
                    ...pending,
                    payload: {
                      ...pending.payload,
                      delta: pending.payload.delta + event.payload.delta,
                    },
                  };
                  pendingBytes += bytes;
                  pendingCount += 1;
                } else {
                  yield* flush;
                  if (
                    !isBatchableAssistantText(event) ||
                    bytes >= PROVIDER_RUNTIME_TEXT_BATCH_MAX_BYTES
                  ) {
                    previous = undefined;
                    yield* processEventReliably(event);
                    return;
                  }
                  pending = event;
                  pendingBytes = bytes;
                  pendingCount = 1;
                  // The adapter queue already hands us a chunk of ready events.
                  // Combine those, but never wait for more to show the first text.
                  leading = !previous || !compatibleAssistantText(previous, event);
                  if (!leading) {
                    const generation = ++timerGeneration;
                    yield* Effect.sleep(PROVIDER_RUNTIME_TEXT_BATCH_WINDOW_MS).pipe(
                      Effect.andThen(
                        lock.withPermits(1)(
                          Effect.suspend(() =>
                            timerGeneration === generation ? flush : Effect.void,
                          ),
                        ),
                      ),
                      Effect.forkScoped,
                    );
                  }
                }
                if (
                  (leading && endOfChunk) ||
                  pendingBytes >= PROVIDER_RUNTIME_TEXT_BATCH_MAX_BYTES ||
                  pendingCount >= PROVIDER_RUNTIME_TEXT_BATCH_MAX_EVENTS
                )
                  yield* flush;
              }),
            ),
          );
        // End, defect, and graceful scope interruption settle every admitted delta
        // before subscription restart or producer shutdown. Controls flush inline.
        yield* Stream.runForEachArray(options.stream, (chunk) =>
          Effect.forEach(chunk, (event, index) => accept(event, index === chunk.length - 1), {
            discard: true,
          }),
        ).pipe(
          Effect.ensuring(lock.withPermits(1)(flush)),
          Effect.ensuring(Effect.sync(() => options.onTextBatchFlusher?.(undefined))),
        );
      }),
    );
  };

  const supervise = (restartAttempt = 0): Effect.Effect<void, never, R> =>
    setHealth(restartAttempt === 0 ? "healthy" : "recovering", restartAttempt).pipe(
      Effect.andThen(runStreamOnce()),
      Effect.matchCauseEffect({
        onFailure: (cause) => {
          if (Cause.hasInterruptsOnly(cause)) {
            return Effect.interrupt;
          }
          const attempt = restartAttempt + 1;
          const delayMs = retryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
          const detail = Cause.pretty(cause);
          return setHealth("recovering", attempt, detail).pipe(
            Effect.andThen(
              Effect.logError("provider.runtime_event_pump.stream_failed", {
                provider: options.provider,
                attempt,
                delayMs,
                cause: detail,
              }),
            ),
            Effect.andThen(Effect.sleep(delayMs)),
            Effect.andThen(supervise(attempt)),
          );
        },
        onSuccess: () => {
          const attempt = restartAttempt + 1;
          const delayMs = retryDelayMs(attempt, retryBaseDelayMs, retryMaxDelayMs);
          const detail = "Adapter runtime event stream ended unexpectedly.";
          return setHealth("recovering", attempt, detail).pipe(
            Effect.andThen(
              Effect.logWarning("provider.runtime_event_pump.stream_ended", {
                provider: options.provider,
                attempt,
                delayMs,
              }),
            ),
            Effect.andThen(Effect.sleep(delayMs)),
            Effect.andThen(supervise(attempt)),
          );
        },
      }),
    );

  return supervise();
}
