// FILE: AcpAdapterSessionSupport.ts
// Purpose: Shares ACP adapter bookkeeping that is independent of a provider's transport details.
// Layer: Provider ACP adapter support
// Exports: provider-independent ACP session bookkeeping and turn-local item scoping helpers.

import * as nodePath from "node:path";
import { isObject } from "effect/Predicate";

import type {
  ProviderApprovalDecision,
  ThreadId,
  ProviderInteractionMode,
  ProviderKind,
  ProviderSession,
  ProviderUserInputAnswers,
  RuntimeMode,
  TurnId,
} from "@synara/contracts";
import { Deferred, Effect, Option, Scope, Semaphore, SynchronizedRef } from "effect";
import type * as Acp from "@agentclientprotocol/sdk";

import { providerHasSynaraGatewayControl } from "../../agentGateway/harnessPolicy.ts";
import {
  TRAPFAST_OFF_BLOCK,
  TRAPFAST_REMINDER_BLOCK,
  trapFastMainBlock,
  withPromptBlocks,
} from "../trapFastMode.ts";
import { REPEATED_FAILURE_NOTE_BLOCK } from "../repeatedFailureGuard.ts";
import { ProviderAdapterSessionNotFoundError } from "../Errors.ts";
import type { AcpSessionMode, AcpSessionModeState, AcpToolCallState } from "./AcpRuntimeModel.ts";
import { forkAcpTurnIdleWatchdog } from "./AcpTurnIdleWatchdog.ts";

export interface AcpSessionModeAliases {
  readonly plan: ReadonlyArray<string>;
  readonly implement: ReadonlyArray<string>;
  readonly approval: ReadonlyArray<string>;
}

function normalizeAcpModeSearchText(mode: AcpSessionMode): string {
  return [mode.id, mode.name, mode.description]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .join(" ")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function findAcpModeByAliases(
  modes: ReadonlyArray<AcpSessionMode>,
  aliases: ReadonlyArray<string>,
): AcpSessionMode | undefined {
  const normalizedAliases = aliases.map((alias) => alias.toLowerCase());
  for (const alias of normalizedAliases) {
    const exact = modes.find((mode) => {
      const id = mode.id.toLowerCase();
      const name = mode.name.toLowerCase();
      return id === alias || name === alias;
    });
    if (exact) {
      return exact;
    }
  }
  for (const alias of normalizedAliases) {
    const partial = modes.find((mode) => normalizeAcpModeSearchText(mode).includes(alias));
    if (partial) {
      return partial;
    }
  }
  return undefined;
}

function isAcpPlanMode(mode: AcpSessionMode, planAliases: ReadonlyArray<string>): boolean {
  return findAcpModeByAliases([mode], planAliases) !== undefined;
}

/** Omitted turn modes are normal execution turns, never inherited Plan turns. */
export function resolveAcpTurnInteractionMode(
  interactionMode: ProviderInteractionMode | undefined,
): ProviderInteractionMode {
  return interactionMode ?? "default";
}

export function resolveRequestedAcpSessionModeId(input: {
  readonly interactionMode: ProviderInteractionMode | undefined;
  readonly runtimeMode: RuntimeMode;
  readonly modeState: AcpSessionModeState | undefined;
  readonly aliases: AcpSessionModeAliases;
}): string | undefined {
  const modeState = input.modeState;
  if (!modeState) {
    return undefined;
  }

  if (input.interactionMode === "plan") {
    return findAcpModeByAliases(modeState.availableModes, input.aliases.plan)?.id;
  }

  if (input.runtimeMode === "approval-required") {
    return (
      findAcpModeByAliases(modeState.availableModes, input.aliases.approval)?.id ??
      findAcpModeByAliases(modeState.availableModes, input.aliases.implement)?.id ??
      modeState.availableModes.find((mode) => !isAcpPlanMode(mode, input.aliases.plan))?.id ??
      modeState.currentModeId
    );
  }

  return (
    findAcpModeByAliases(modeState.availableModes, input.aliases.implement)?.id ??
    findAcpModeByAliases(modeState.availableModes, input.aliases.approval)?.id ??
    modeState.availableModes.find((mode) => !isAcpPlanMode(mode, input.aliases.plan))?.id ??
    modeState.currentModeId
  );
}

export function makeAcpSessionLookup<Session extends { readonly stopped: boolean }>(
  provider: ProviderKind,
  sessions: ReadonlyMap<ThreadId, Session>,
) {
  return (threadId: ThreadId): Effect.Effect<Session, ProviderAdapterSessionNotFoundError> => {
    const session = sessions.get(threadId);
    return session && !session.stopped
      ? Effect.succeed(session)
      : Effect.fail(new ProviderAdapterSessionNotFoundError({ provider, threadId }));
  };
}

export interface AcpThreadLock {
  <A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
}

// Serializes lifecycle mutations per thread while allowing unrelated ACP sessions to proceed.
export function makeAcpThreadLock(): Effect.Effect<AcpThreadLock> {
  return SynchronizedRef.make(new Map<string, Semaphore.Semaphore>()).pipe(
    Effect.map((locksRef) => {
      const get = (threadId: string) =>
        SynchronizedRef.modifyEffect(locksRef, (current) => {
          const existing = Option.fromNullishOr(current.get(threadId));
          return Option.match(existing, {
            onNone: () =>
              Semaphore.make(1).pipe(
                Effect.map((semaphore) => {
                  const next = new Map(current);
                  next.set(threadId, semaphore);
                  return [semaphore, next] as const;
                }),
              ),
            onSome: (semaphore) => Effect.succeed([semaphore, current] as const),
          });
        });
      return (<A, E, R>(threadId: string, effect: Effect.Effect<A, E, R>) =>
        Effect.flatMap(get(threadId), (semaphore) =>
          semaphore.withPermit(effect),
        )) satisfies AcpThreadLock;
    }),
  );
}

// Resolves outstanding permission requests before an ACP child is closed.
export function settleAcpPendingApprovalsAsCancelled(
  pendingApprovals: ReadonlyMap<
    unknown,
    { readonly decision: Deferred.Deferred<ProviderApprovalDecision> }
  >,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingApprovals.values()),
    (pending) => Deferred.succeed(pending.decision, "cancel").pipe(Effect.ignore),
    { discard: true },
  );
}

// Resolves outstanding elicitation requests so shutdown cannot strand their handlers.
export function settleAcpPendingUserInputsAsEmptyAnswers(
  pendingUserInputs: ReadonlyMap<
    unknown,
    { readonly answers: Deferred.Deferred<ProviderUserInputAnswers> }
  >,
): Effect.Effect<void> {
  return Effect.forEach(
    Array.from(pendingUserInputs.values()),
    (pending) => Deferred.succeed(pending.answers, {}).pipe(Effect.ignore),
    { discard: true },
  );
}

// Accepts only finite, non-negative USD totals from ACP cost notifications.
export function readAcpUsdCost(cost: Acp.Cost | null | undefined): number | undefined {
  if (!cost || cost.currency.toUpperCase() !== "USD" || !Number.isFinite(cost.amount)) {
    return undefined;
  }
  return cost.amount >= 0 ? cost.amount : undefined;
}

export function recordAcpSessionCost(
  context: { latestSessionCostUsd: number | undefined },
  cost: Acp.Cost | null | undefined,
): void {
  const sessionCostUsd = readAcpUsdCost(cost);
  if (sessionCostUsd !== undefined) {
    context.latestSessionCostUsd = sessionCostUsd;
  }
}

export function finalizeAcpActiveTurnCost(context: { latestSessionCostUsd: number | undefined }): {
  readonly cumulativeCostUsd?: number;
} {
  return context.latestSessionCostUsd !== undefined
    ? { cumulativeCostUsd: context.latestSessionCostUsd }
    : {};
}

// Holds the active-turn window open until session/update events that were
// already enqueued when the prompt response resolved have been fully handled
// by the adapter's notification consumer, so they settle with their turn
// attribution (and recorded failed-tool detail) intact. Snapshotting the
// runtime's enqueued count and waiting for the adapter's processed count to
// catch up is immune to stream chunk buffering and in-flight handlers, unlike
// a queue-size probe. Returns immediately when the consumer kept up; bounded
// so a chatty stream cannot stall settlement past the cap.
export function waitForAcpQueuedTurnEventsDrained(input: {
  readonly sessionUpdatesEnqueuedCount: Effect.Effect<number>;
  readonly sessionUpdatesProcessed: () => number;
  readonly maxWaitMs: number;
  readonly pollMs: number;
}): Effect.Effect<void> {
  return Effect.gen(function* () {
    const target = yield* input.sessionUpdatesEnqueuedCount;
    const startedAt = Date.now();
    while (input.sessionUpdatesProcessed() < target && Date.now() - startedAt < input.maxWaitMs) {
      yield* Effect.sleep(input.pollMs);
    }
  });
}

export function forkAcpAdapterTurnIdleWatchdog(input: {
  readonly context: {
    readonly scope: Scope.Closeable;
    readonly pendingApprovals: { readonly size: number };
    readonly pendingUserInputs: { readonly size: number };
    activeTurnId: TurnId | undefined;
    lastTurnActivityAt: number | undefined;
    stopped: boolean;
  };
  readonly turnId: TurnId;
  readonly idleTimeoutMs: number;
  readonly deadline?: { at: number; onElapsed: () => Effect.Effect<void> };
  readonly currentIdleTimeoutMs?: () => number;
  readonly checkIntervalMs: number;
  readonly onIdleTimeout: (idleMs: number) => Effect.Effect<void>;
}) {
  const { context } = input;
  return forkAcpTurnIdleWatchdog({
    idleTimeoutMs: input.idleTimeoutMs,
    ...(input.deadline ? { deadline: input.deadline } : {}),
    ...(input.currentIdleTimeoutMs ? { currentIdleTimeoutMs: input.currentIdleTimeoutMs } : {}),
    checkIntervalMs: input.checkIntervalMs,
    scope: context.scope,
    isTurnActive: () => context.activeTurnId === input.turnId && !context.stopped,
    isAwaitingHuman: () => context.pendingApprovals.size > 0 || context.pendingUserInputs.size > 0,
    lastActivityAt: () => context.lastTurnActivityAt ?? Date.now(),
    touchActivity: () => {
      context.lastTurnActivityAt = Date.now();
    },
    onIdleTimeout: input.onIdleTimeout,
  });
}

export function withAcpPlanModePrompt(input: {
  readonly text: string;
  readonly interactionMode?: ProviderInteractionMode;
  readonly promptPrefix: string;
}): string {
  if (input.interactionMode !== "plan") {
    return input.text;
  }

  const text = input.text.trim();
  return text.length > 0 ? `${input.promptPrefix}\n\nUser request:\n${text}` : input.promptPrefix;
}

/** Per-session TrapFast delivery marks; lives on the adapter session context. */
export interface AcpTrapFastDeliveryState {
  /** Main block (a) already sent in this provider session. */
  trapFastMainDelivered?: boolean | undefined;
  /** The last delivered turn had the mode on, so turning it off owes block (e). */
  trapFastActive?: boolean | undefined;
}

const ACP_SLASH_COMMAND = /^\/([a-z][\w:-]*)(?:\s|$)/i;

/**
 * A native command must stay the first text the provider sees. Without a
 * discovered command list (provider without discovery, startup race) the
 * `/name` shape alone decides.
 */
export function isAcpNativeSlashCommand(
  text: string | undefined,
  nativeCommandNames?: ReadonlySet<string>,
): boolean {
  const name = ACP_SLASH_COMMAND.exec(text?.trim() ?? "")?.[1];
  if (name === undefined) return false;
  if (nativeCommandNames === undefined || nativeCommandNames.size === 0) return true;
  return nativeCommandNames.has(name);
}

/** Names from the provider's `available_commands_update`; empty when unavailable. */
export function readAcpNativeCommandNames(runtime: {
  readonly getAvailableCommands: Effect.Effect<ReadonlyArray<Acp.AvailableCommand>, unknown>;
}): Effect.Effect<ReadonlySet<string>> {
  return runtime.getAvailableCommands.pipe(
    Effect.map((commands) => new Set(commands.map((command) => command.name))),
    Effect.orElseSucceed((): ReadonlySet<string> => new Set()),
  );
}

/**
 * TrapFast prompt text for one ACP turn, or null when nothing is owed.
 * Mode on: block (a) once per provider session, then reminder (d) every turn.
 * Mode off after an on turn: block (e) once. Native commands get no block and
 * leave the marks untouched. Marks are taken when the prompt is composed,
 * like the harness policy in the same adapters. A requested repeated-failure
 * note is appended after the TrapFast blocks, once per flagged turn.
 */
export function takeAcpTrapFastPromptText(
  state: AcpTrapFastDeliveryState,
  input: AcpTrapFastPromptInput,
): string | null {
  const plan = planAcpTrapFastPrompt(state, input);
  if (plan === null) return null;
  applyAcpTrapFastDelivery(state, plan.next);
  return plan.text;
}

export interface AcpTrapFastPromptInput {
  readonly provider: ProviderKind;
  readonly scopedGatewayConnectionAvailable: boolean;
  readonly trapFastMode: boolean | undefined;
  readonly text: string | undefined;
  readonly nativeCommandNames?: ReadonlySet<string> | undefined;
  /** The reactor owes this turn the hidden repeated-failure note. */
  readonly repeatedFailureNote?: boolean | undefined;
}

export interface AcpTrapFastDeliveryMarks {
  readonly trapFastActive: boolean;
  readonly trapFastMainDelivered: boolean;
}

/** Text owed for one turn plus the marks to store once the provider accepts it. */
export interface AcpTrapFastPromptPlan {
  readonly text: string;
  readonly includesMain: boolean;
  readonly next: AcpTrapFastDeliveryMarks;
}

/**
 * Same rules as {@link takeAcpTrapFastPromptText} without touching the marks,
 * for adapters that store them only after the provider accepts the turn.
 */
export function planAcpTrapFastPrompt(
  state: AcpTrapFastDeliveryState,
  input: AcpTrapFastPromptInput,
): AcpTrapFastPromptPlan | null {
  if (isAcpNativeSlashCommand(input.text, input.nativeCommandNames)) return null;
  // The hidden loop note (FAST-13) rides the same part, with or without the mode.
  const noteBlocks = input.repeatedFailureNote === true ? [REPEATED_FAILURE_NOTE_BLOCK] : [];
  if (input.trapFastMode !== true) {
    if (state.trapFastActive !== true) {
      if (noteBlocks.length === 0) return null;
      return {
        text: withPromptBlocks({ text: "", blocks: noteBlocks }),
        includesMain: false,
        next: {
          trapFastActive: false,
          trapFastMainDelivered: state.trapFastMainDelivered === true,
        },
      };
    }
    return {
      text:
        noteBlocks.length === 0
          ? TRAPFAST_OFF_BLOCK
          : withPromptBlocks({ text: "", blocks: [TRAPFAST_OFF_BLOCK, ...noteBlocks] }),
      includesMain: false,
      next: { trapFastActive: false, trapFastMainDelivered: false },
    };
  }
  const includesMain = state.trapFastMainDelivered !== true;
  const blocks = includesMain
    ? [
        trapFastMainBlock({
          gatewayControlAvailable: providerHasSynaraGatewayControl(input),
        }),
        TRAPFAST_REMINDER_BLOCK,
      ]
    : [TRAPFAST_REMINDER_BLOCK];
  return {
    text: withPromptBlocks({ text: "", blocks: [...blocks, ...noteBlocks] }),
    includesMain,
    next: { trapFastActive: true, trapFastMainDelivered: true },
  };
}

export function applyAcpTrapFastDelivery(
  state: AcpTrapFastDeliveryState,
  next: AcpTrapFastDeliveryMarks,
): void {
  // Only changed marks are written, so a note-only turn leaves the state as it was.
  if ((state.trapFastActive === true) !== next.trapFastActive) {
    state.trapFastActive = next.trapFastActive;
  }
  if ((state.trapFastMainDelivered === true) !== next.trapFastMainDelivered) {
    state.trapFastMainDelivered = next.trapFastMainDelivered;
  }
}

/** Same as {@link takeAcpTrapFastPromptText}, as an ACP text content block. */
export function takeAcpTrapFastTextPart(
  state: AcpTrapFastDeliveryState,
  input: Parameters<typeof takeAcpTrapFastPromptText>[1],
): { readonly type: "text"; readonly text: string } | null {
  const text = takeAcpTrapFastPromptText(state, input);
  return text === null ? null : { type: "text", text };
}

export function resolveAcpSessionCwd(
  inputCwd: string | undefined,
  server: { readonly cwd: string; readonly homeDir: string },
  sessionCwd?: string,
): string | undefined {
  const cwd = inputCwd?.trim() || sessionCwd?.trim() || server.cwd.trim() || server.homeDir.trim();
  return cwd ? nodePath.resolve(cwd) : undefined;
}

export function readAcpResumeSessionId(cursor: unknown, version: number): string | undefined {
  if (!isObject(cursor) || cursor.schemaVersion !== version) return undefined;
  return typeof cursor.sessionId === "string" ? cursor.sessionId.trim() || undefined : undefined;
}

export function setAcpDiscoveryCacheEntry<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > 16) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

// A stale segment can close before any visible assistant text arrives.
export function isRenderableAcpAssistantDelta(input: {
  readonly streamKind?: string | undefined;
  readonly text: string;
}): boolean {
  return input.streamKind !== "reasoning_text" && input.text.trim().length > 0;
}

// Droid and OMP expose the parent Task but not its child session's progress.
export function isAcpNestedTaskToolCall(toolCall: AcpToolCallState): boolean {
  if (toolCall.title?.trim().toLowerCase() === "task") return true;
  const rawInput = toolCall.data.rawInput;
  return (
    typeof rawInput === "object" &&
    rawInput !== null &&
    "subagent_type" in rawInput &&
    typeof rawInput.subagent_type === "string"
  );
}

export function shouldIgnoreAcpInterrupt(
  requested: TurnId | undefined,
  active: TurnId | undefined,
): boolean {
  // A turn-specific stop is stale during startup, before a new id is known.
  return requested !== undefined && requested !== active;
}

export function clearAcpActiveTurn<PromptFiber, InteractionMode>(
  context: {
    activeTurnId: TurnId | undefined;
    activeTurnHadAssistantContent: boolean;
    activeAssistantItemsWithContent: { clear(): void };
    activeTurnFailedToolDetail: string | undefined;
    activePromptFiber: PromptFiber | undefined;
    activeInteractionMode: InteractionMode | undefined;
    session: ProviderSession;
  },
  turnId: TurnId,
): boolean {
  if (context.activeTurnId !== turnId) {
    return false;
  }

  context.activeTurnId = undefined;
  context.activeTurnHadAssistantContent = false;
  context.activeAssistantItemsWithContent.clear();
  context.activeTurnFailedToolDetail = undefined;
  context.activePromptFiber = undefined;
  context.activeInteractionMode = undefined;
  const { activeTurnId: _activeTurnId, ...session } = context.session;
  context.session = session;
  return true;
}

export function scopeAcpRuntimeItemIdForTurn(
  provider: string,
  turnId: TurnId,
  itemId: string,
): string {
  return `${provider}:${turnId}:${itemId}`;
}

// Preserves the provider-native tool id while making the public runtime id turn-local.
export function scopeAcpToolCallStateForTurn(
  provider: string,
  turnId: TurnId,
  toolCall: AcpToolCallState,
): AcpToolCallState {
  return {
    ...toolCall,
    toolCallId: scopeAcpRuntimeItemIdForTurn(provider, turnId, toolCall.toolCallId),
    data: {
      ...toolCall.data,
      providerToolCallId: toolCall.toolCallId,
    },
  };
}

export function acceptAcpPlanUpdate(
  context: { activeTurnId: TurnId | undefined; lastPlanFingerprint: string | undefined },
  payload: unknown,
): boolean {
  const fingerprint = `${context.activeTurnId ?? "no-turn"}:${JSON.stringify(payload)}`;
  if (context.lastPlanFingerprint === fingerprint) return false;
  context.lastPlanFingerprint = fingerprint;
  return true;
}
