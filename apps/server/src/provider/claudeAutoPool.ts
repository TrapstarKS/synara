// FILE: provider/claudeAutoPool.ts
// Purpose: The models Claude "Auto" may route between for one instance (D-162, D-167).
// A slot enters the pool only when its instance is enabled, its model was discovered on
// that account and the gateway target validation accepts it. The pool never adds a model
// outside the configured slots and never looks at another instance or account.

import {
  CLAUDE_AUTO_EFFORT_OPTIONS,
  ClaudeAutoRoutingSettings,
  type ClaudeAutoEffort,
  type ModelAutoRoutingSlot,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
  type ServerSettings,
} from "@synara/contracts";
import { stripClaudeContextWindowSuffix } from "@synara/shared/model";
import { deriveProviderInstances } from "@synara/shared/providerInstances";
import { Effect, Option, Schema } from "effect";

import {
  loadAgentGatewayProviderCatalog,
  resolveAgentGatewayTarget,
  type AgentGatewayProviderAvailability,
} from "../agentGateway/targetResolver.ts";
import { summarizeProviderUsageForAgent } from "../providerUsage/agent.ts";
import type { ProviderDiscoveryServiceShape } from "./Services/ProviderDiscoveryService.ts";

const PROVIDER = "claudeAgent";
// Cheapest first. Basic is optional: unset, it never enters the pool and is not reported unavailable.
const SLOT_ORDER = [
  "basic",
  "light",
  "standard",
  "heavy",
] as const satisfies ModelAutoRoutingSlot[];
// D-163: Light is Haiku when the account lists it, else Sonnet 5 at low effort.
const DEFAULT_SLOTS = Schema.decodeSync(ClaudeAutoRoutingSettings)({}).slots;
const LIGHT_FALLBACK = { model: DEFAULT_SLOTS.standard.model, effort: "low" } as const;
// D-163 names concrete models, but an account serving a newer generation lists only
// the family alias resolved to another id. An untouched default slot follows it.
const DEFAULT_SLOT_FAMILY = {
  light: "haiku",
  standard: "sonnet",
  heavy: "opus",
} as const satisfies Record<Exclude<ModelAutoRoutingSlot, "basic">, string>;

export interface ClaudeAutoPoolSlot {
  readonly slot: ModelAutoRoutingSlot;
  readonly model: string;
  readonly effort: ClaudeAutoEffort;
  readonly maxEffort: ClaudeAutoEffort;
}

export type ClaudeAutoPoolReason =
  | "provider-disabled"
  | "instance-disabled"
  | `slot-unavailable:${ModelAutoRoutingSlot}`
  | `slot-fallback:${ModelAutoRoutingSlot}`
  | `slot-max-effort-capped:${ModelAutoRoutingSlot}`;

export interface ClaudeAutoPool {
  readonly instanceId: string;
  /** Usable slots in basic → heavy order. Empty means Auto must fail visibly. */
  readonly slots: ReadonlyArray<ClaudeAutoPoolSlot>;
  readonly reasons: ReadonlyArray<ClaudeAutoPoolReason>;
  /** Stale or missing usage is `fresh: false` with no percentage, so it adjusts nothing. */
  readonly usage: { readonly remainingPercent?: number; readonly fresh: boolean };
}

function usageForInstance(
  instanceId: string,
  snapshot: ServerProviderUsageSnapshot | null | undefined,
  nowMs: number | undefined,
): ClaudeAutoPool["usage"] {
  // A snapshot from another account never counts; legacy snapshots carry no
  // instance and only describe the default one.
  const own = snapshot && (snapshot.instanceId ?? PROVIDER) === instanceId ? snapshot : null;
  const summary = summarizeProviderUsageForAgent({
    provider: PROVIDER,
    enabled: true,
    snapshot: own,
    ...(nowMs !== undefined ? { checkedAtMs: nowMs } : {}),
  });
  const remaining = summary.quotaWindows.flatMap((window) =>
    window.availability === "available" && window.remainingPercent !== undefined
      ? [window.remainingPercent]
      : [],
  );
  if (summary.availability === "unavailable" || remaining.length === 0) return { fresh: false };
  return { remainingPercent: Math.min(...remaining), fresh: true };
}

function claudeAvailability(
  instances: ReturnType<typeof deriveProviderInstances>,
  statuses: ReadonlyArray<ServerProviderStatus>,
): AgentGatewayProviderAvailability {
  return {
    enabled: true,
    instances: instances.map((instance) => {
      const status = statuses.find(
        (entry) => entry.driver === PROVIDER && entry.instanceId === instance.instanceId,
      );
      return {
        instanceId: instance.instanceId,
        displayName: instance.displayName,
        isDefault: instance.isDefault,
        enabled: instance.enabled,
        ...(status ? { available: status.available, authStatus: status.authStatus } : {}),
      };
    }),
  };
}

export function resolveClaudeAutoPool(input: {
  readonly instanceId: string;
  readonly settings: ServerSettings;
  readonly statuses: ReadonlyArray<ServerProviderStatus>;
  readonly discovery: ProviderDiscoveryServiceShape;
  readonly usageSnapshot?: ServerProviderUsageSnapshot | null;
  readonly nowMs?: number;
}): Effect.Effect<ClaudeAutoPool> {
  return Effect.gen(function* () {
    const { instanceId } = input;
    const usage = usageForInstance(instanceId, input.usageSnapshot, input.nowMs);
    const empty = (reasons: ClaudeAutoPoolReason[]): ClaudeAutoPool => ({
      instanceId,
      slots: [],
      reasons,
      usage,
    });
    const claude = input.settings.providers.claudeAgent;
    if (!claude.enabled) return empty(["provider-disabled"]);
    const instances = deriveProviderInstances(input.settings).filter(
      (instance) => instance.driver === PROVIDER,
    );
    if (!instances.some((instance) => instance.instanceId === instanceId && instance.enabled)) {
      return empty(["instance-disabled"]);
    }
    const availability = claudeAvailability(instances, input.statuses);
    // The gateway accepts the provider default without a catalog; Auto needs
    // every slot model actually discovered on this account.
    const catalog = yield* loadAgentGatewayProviderCatalog({
      provider: PROVIDER,
      discovery: input.discovery,
      availability,
      instanceId,
    });
    const discovered = catalog.available && catalog.models.length > 0;
    // The account's current model for a family alias (`haiku` → `claude-haiku-5-5`).
    const accountFamilyModel = (alias: string): string | undefined => {
      const resolved = catalog.models.find((model) => model.slug === alias)?.resolvedModel;
      return resolved ? stripClaudeContextWindowSuffix(resolved) : undefined;
    };
    const accepts = (model: string, effort: ClaudeAutoEffort) =>
      resolveAgentGatewayTarget({
        target: { provider: PROVIDER, instanceId, model, options: { effort } },
        discovery: input.discovery,
        availability,
      }).pipe(
        Effect.as(true),
        Effect.catch(() => Effect.succeed(false)),
      );

    const results = yield* Effect.forEach(SLOT_ORDER, (slot) =>
      Effect.gen(function* () {
        const reasons: ClaudeAutoPoolReason[] = [];
        const configured = claude.autoRouting.slots[slot];
        // An unset Basic slot is simply not part of the pool.
        if (!configured) return { slot: null, reasons };
        if (!discovered) return { slot: null, reasons: [`slot-unavailable:${slot}` as const] };
        const configuredCandidate: ClaudeAutoPoolSlot = { slot, ...configured };
        // Only an untouched default slot may fall back; a model the user picked never is.
        const fallbacks: ClaudeAutoPoolSlot[] = [];
        if (slot !== "basic" && configured.model === DEFAULT_SLOTS[slot].model) {
          const family = accountFamilyModel(DEFAULT_SLOT_FAMILY[slot]);
          if (family) fallbacks.push({ ...configuredCandidate, model: family });
          if (slot === "light") {
            fallbacks.push({ ...configuredCandidate, ...LIGHT_FALLBACK });
            const sonnet = accountFamilyModel(DEFAULT_SLOT_FAMILY.standard);
            if (sonnet)
              fallbacks.push({ ...configuredCandidate, ...LIGHT_FALLBACK, model: sonnet });
          }
        }
        let candidate: ClaudeAutoPoolSlot | undefined;
        for (const option of [configuredCandidate, ...fallbacks]) {
          if (option !== configuredCandidate && option.model === configuredCandidate.model)
            continue;
          if (yield* accepts(option.model, option.effort)) {
            candidate = option;
            break;
          }
        }
        if (!candidate) return { slot: null, reasons: [`slot-unavailable:${slot}` as const] };
        if (candidate !== configuredCandidate) reasons.push(`slot-fallback:${slot}`);
        if (
          candidate.maxEffort !== candidate.effort &&
          !(yield* accepts(candidate.model, candidate.maxEffort))
        ) {
          candidate = { ...candidate, maxEffort: candidate.effort };
          reasons.push(`slot-max-effort-capped:${slot}`);
        }
        return { slot: candidate, reasons };
      }),
    );
    return {
      instanceId,
      slots: results.flatMap((result) => (result.slot ? [result.slot] : [])),
      reasons: results.flatMap((result) => result.reasons),
      usage,
    };
  });
}

/**
 * Stamp `autoAvailable` on Claude statuses for the web picker, agents and
 * capabilities. A slow catalog leaves the field unset (unknown) instead of
 * delaying status delivery.
 */
export function withClaudeAutoAvailability(input: {
  readonly statuses: ReadonlyArray<ServerProviderStatus>;
  readonly settings: ServerSettings;
  readonly discovery: ProviderDiscoveryServiceShape;
}): Effect.Effect<ReadonlyArray<ServerProviderStatus>> {
  return Effect.forEach(
    input.statuses,
    (status) =>
      status.driver !== PROVIDER
        ? Effect.succeed(status)
        : resolveClaudeAutoPool({
            instanceId: status.instanceId,
            settings: input.settings,
            statuses: input.statuses,
            discovery: input.discovery,
          }).pipe(
            Effect.timeoutOption("2 seconds"),
            Effect.map(
              Option.match({
                onNone: () => status,
                onSome: (pool) => ({ ...status, autoAvailable: pool.slots.length > 0 }),
              }),
            ),
          ),
    { concurrency: "unbounded" },
  );
}

/**
 * A follow-up keeps the model and effort of the thread's previous Auto turn, since a model or
 * effort change re-reads the whole context without the prompt cache. When that model left its
 * slot (a slot that is briefly unavailable after a restart or a slow model list, or a slot the
 * owner changed), it goes back into the slot for this thread as long as it still runs on this
 * account; otherwise the pool is returned unchanged and Auto routes again.
 */
export function keepPreviousClaudeAutoModel(input: {
  readonly pool: ClaudeAutoPool;
  readonly previous:
    | {
        readonly slot: ModelAutoRoutingSlot;
        readonly model: string;
        readonly effort?: ClaudeAutoEffort | undefined;
      }
    | null
    | undefined;
  readonly settings: ServerSettings;
  readonly statuses: ReadonlyArray<ServerProviderStatus>;
  readonly discovery: ProviderDiscoveryServiceShape;
}): Effect.Effect<ClaudeAutoPool> {
  return Effect.gen(function* () {
    const { pool, previous } = input;
    if (!previous || pool.slots.length === 0) return pool;
    const current = pool.slots.find((slot) => slot.slot === previous.slot);
    if (current?.model === previous.model) return pool;
    const effort = previous.effort ?? current?.effort ?? "medium";
    const instances = deriveProviderInstances(input.settings).filter(
      (instance) => instance.driver === PROVIDER,
    );
    const runs = yield* resolveAgentGatewayTarget({
      target: {
        provider: PROVIDER,
        instanceId: pool.instanceId,
        model: previous.model,
        options: { effort },
      },
      discovery: input.discovery,
      availability: claudeAvailability(instances, input.statuses),
    }).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (!runs) return pool;
    const kept: ClaudeAutoPoolSlot = {
      slot: previous.slot,
      model: previous.model,
      effort: current && effortRank(current.effort) <= effortRank(effort) ? current.effort : effort,
      maxEffort: effort,
    };
    const slots = SLOT_ORDER.flatMap((slot) =>
      slot === previous.slot ? [kept] : pool.slots.filter((entry) => entry.slot === slot),
    );
    return { ...pool, slots };
  });
}

const effortRank = (effort: ClaudeAutoEffort) => CLAUDE_AUTO_EFFORT_OPTIONS.indexOf(effort);
