/**
 * ORQ-24: synara_delegate with wait: true holds the call for a short window on
 * the worker's pinned run. A finished worker returns inline exactly once; a
 * slower one stays with the durable continuation. The owner switch between the
 * two is one CAS on the caller's wait row (awaitRepository.claimInlineDelivery).
 */
import { ThreadId, type SynaraWaitedThreadResult } from "@synara/contracts";
import { Effect, Option, Schema } from "effect";

import type { ProjectionSnapshotQueryShape } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import type { ProjectionTurnRepositoryShape } from "../persistence/Services/ProjectionTurns.ts";
import { isProviderApiErrorText } from "@synara/shared/providerApiErrorText";
import { makeAwaitRepository } from "./awaitRepository.ts";
import type { CompletionRepository } from "./completionRepository.ts";
import { formatOrchestraResults, orchestraTurnUsage } from "./orchestraResult.ts";
import {
  blockedNoticeKey,
  blockedNoticePayload,
  makeNoticeRepository,
  WAIT_BLOCKED_NOTICE,
} from "./noticeRepository.ts";
import {
  makeOrchestraChildStateReader,
  orchestraStateNote,
  type OrchestraTerminalState,
} from "./orchestraChildState.ts";
import { makePinnedThreadResultReader } from "./pinnedThreadResult.ts";
import { modelSelectionEffort } from "./targetResolver.ts";
import { deriveAgentThreadStatus } from "./threadSummary.ts";

export const ORCHESTRA_INLINE_WAIT_DEFAULT_MS = 30_000;
export const ORCHESTRA_INLINE_WAIT_MAX_MS = 45_000;

const FIRST_POLL_DELAY_MS = 200;
const MAX_POLL_DELAY_MS = 1_000;

export type OrchestraInlineWaitOutcome =
  | {
      /** The worker finished and this call owns its delivery. */
      readonly kind: "delivered";
      readonly state: OrchestraTerminalState;
      readonly text: string;
      /** ORQ-27: Synara's reason for this end state, for the orchestrator. */
      readonly note: string;
    }
  | {
      /** The worker is blocked on the owner; the continuation still delivers its result. */
      readonly kind: "blocked";
      readonly state: "waiting-for-approval" | "waiting-for-user-input";
    }
  | {
      /** Still running (or the continuation already owns it); the continuation delivers. */
      readonly kind: "running";
    };

export const clampOrchestraInlineWaitMs = (timeoutMs: number | undefined): number =>
  Math.min(
    ORCHESTRA_INLINE_WAIT_MAX_MS,
    Math.max(0, Math.floor(timeoutMs ?? ORCHESTRA_INLINE_WAIT_DEFAULT_MS)),
  );

const StoredTargets = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      pin: Schema.Struct({
        threadId: Schema.String,
        runId: Schema.NullOr(Schema.String),
        messageId: Schema.NullOr(Schema.String),
      }),
      deliveredInline: Schema.optionalKey(Schema.Literal(true)),
    }),
  ),
);
const decodeStoredTargets = Schema.decodeUnknownEffect(StoredTargets);

export const makeOrchestraInlineWait = (dependencies: {
  readonly snapshotQuery: ProjectionSnapshotQueryShape;
  readonly projectionTurns: ProjectionTurnRepositoryShape;
  readonly completionRepository: CompletionRepository;
}) =>
  Effect.gen(function* () {
    const repository = yield* makeAwaitRepository;
    const notices = yield* makeNoticeRepository;
    const childState = yield* makeOrchestraChildStateReader;
    const readResult = yield* makePinnedThreadResultReader({
      snapshotQuery: dependencies.snapshotQuery,
      projectionTurns: dependencies.projectionTurns,
      repository: dependencies.completionRepository,
    });

    /** The worker's full final text (the pinned reader keeps only a short summary) and turn usage. */
    const readTurn = (result: SynaraWaitedThreadResult) =>
      Effect.gen(function* () {
        if (result.runId === null) return { text: result.summary, usage: undefined };
        const runId = result.runId;
        const detail = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadDetailById(result.threadId),
        );
        const message = detail?.messages.findLast(
          (entry) =>
            entry.role === "assistant" &&
            entry.turnId === runId &&
            !isProviderApiErrorText(entry.text),
        );
        return {
          text: message?.text ?? result.summary,
          usage: detail ? orchestraTurnUsage(detail.activities, runId) : undefined,
        };
      });

    const render = (result: SynaraWaitedThreadResult) =>
      Effect.gen(function* () {
        const shell = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadShellById(result.threadId),
        );
        const state = yield* childState(result);
        const turn = yield* readTurn(result);
        const resultText = turn.text;
        const text = formatOrchestraResults([
          {
            threadId: result.threadId,
            title: shell?.title ?? null,
            provider: shell?.modelSelection.provider ?? null,
            model: shell?.modelSelection.model ?? null,
            effort: shell ? (modelSelectionEffort(shell.modelSelection) ?? null) : null,
            state,
            resultText,
            error: result.error,
            ...(turn.usage ? { usage: turn.usage } : {}),
          },
        ]);
        return {
          kind: "delivered" as const,
          state,
          text,
          note: orchestraStateNote(state, resultText),
        };
      });

    const callerActive = (check?: () => Effect.Effect<void, unknown>) =>
      check
        ? check().pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
        : Effect.succeed(true);

    /** One pass: deliver, report a blocked worker, or null to keep waiting. */
    const attempt = (input: {
      readonly callerThreadId: string;
      readonly callerTurnId: string;
      readonly threadId: string;
      readonly assertCallerActive?: () => Effect.Effect<void, unknown>;
    }) =>
      Effect.gen(function* () {
        const row = yield* repository.getByScope(input.callerThreadId, input.callerTurnId);
        if (!row) return { kind: "running" as const };
        const targets = yield* decodeStoredTargets(row.targetsJson);
        const target = targets.find((entry) => entry.pin.threadId === input.threadId);
        if (!target) return { kind: "running" as const };
        // The continuation froze the row first: it owns every result now.
        if (!target.deliveredInline && (row.state !== "waiting" || row.dispatchJson !== null))
          return { kind: "running" as const };
        const result = yield* readResult(target.pin);
        if (result?.terminal) {
          // Materialize the whole reply before acknowledging it. A failed read
          // or a retired caller must leave delivery to the durable continuation.
          const reply = yield* render(result);
          if (!(yield* callerActive(input.assertCallerActive))) return { kind: "running" as const };
          const claimed = yield* repository.claimInlineDelivery({
            callerThreadId: input.callerThreadId,
            callerTurnId: input.callerTurnId,
            waitId: row.waitId,
            pin: target.pin,
            result,
          });
          return claimed ? reply : null;
        }
        const shell = Option.getOrUndefined(
          yield* dependencies.snapshotQuery.getThreadShellById(ThreadId.makeUnsafe(input.threadId)),
        );
        const status = shell ? deriveAgentThreadStatus(shell) : null;
        if (status === "waiting-for-approval" || status === "waiting-for-user-input") {
          // ORQ-29: this tool reply is the orchestrator's one notice per interaction, so
          // the HUB-50 sweep finds the notice already written and consumed.
          const otherCount = Math.max(
            0,
            new Set(targets.map((entry) => entry.pin.threadId)).size - 1,
          );
          const interactions = yield* notices.pendingInteractions([input.threadId]);
          if (!(yield* callerActive(input.assertCallerActive))) return { kind: "running" as const };
          for (const interaction of interactions) {
            yield* notices.insert({
              scope: "wait",
              scopeId: row.waitId,
              threadId: input.callerThreadId,
              kind: WAIT_BLOCKED_NOTICE,
              dedupeKey: blockedNoticeKey(row.waitId, interaction),
              payload: blockedNoticePayload(row.waitId, interaction, otherCount),
              consumedTurnId: input.callerTurnId,
            });
          }
          return { kind: "blocked" as const, state: status };
        }
        return null;
      });

    /**
     * Waits up to timeoutMs (clamped to 45 s) for the worker's pinned run.
     * Interrupting the calling fiber (tool-call cancellation) stops the wait at
     * once; nothing is claimed, so the continuation still delivers.
     */
    return (input: {
      readonly callerThreadId: string;
      readonly callerTurnId: string;
      readonly threadId: string;
      readonly timeoutMs?: number;
      /** Fails once the orchestrator turn is no longer active. */
      readonly assertCallerActive?: () => Effect.Effect<void, unknown>;
    }): Effect.Effect<OrchestraInlineWaitOutcome, unknown> =>
      Effect.gen(function* () {
        const deadline = Date.now() + clampOrchestraInlineWaitMs(input.timeoutMs);
        let delayMs = FIRST_POLL_DELAY_MS;
        while (true) {
          const outcome = yield* attempt(input);
          if (outcome) return outcome;
          const remaining = deadline - Date.now();
          if (remaining <= 0) return { kind: "running" as const };
          yield* Effect.sleep(Math.min(delayMs, remaining));
          delayMs = Math.min(MAX_POLL_DELAY_MS, Math.ceil(delayMs * 1.5));
          if (!(yield* callerActive(input.assertCallerActive))) return { kind: "running" as const };
        }
      });
  });

export type OrchestraInlineWait = Effect.Success<ReturnType<typeof makeOrchestraInlineWait>>;
