// FILE: provider/claudeAutoPool.ts
// Purpose: The models Claude "Auto" may route between for one instance (D-162, D-167).
// A slot enters the pool only when its instance is enabled, its model was discovered on
// that account and the gateway target validation accepts it. The pool never adds a model
// outside the configured slots and never looks at another instance or account.

import {
  ClaudeAutoRoutingSettings,
  type ClaudeAutoEffort,
  type ModelAutoRoutingSlot,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
  type ServerSettings,
} from "@synara/contracts";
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
const SLOT_ORDER = ["light", "standard", "heavy"] as const satisfies ModelAutoRoutingSlot[];
// D-163: Light is Haiku when the account lists it, else Sonnet 5 at low effort.
const DEFAULT_SLOTS = Schema.decodeSync(ClaudeAutoRoutingSettings)({}).slots;
const LIGHT_FALLBACK = { model: DEFAULT_SLOTS.standard.model, effort: "low" } as const;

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
  /** Usable slots in light → heavy order. Empty means Auto must fail visibly. */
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
    const availability: AgentGatewayProviderAvailability = {
      enabled: true,
      instances: instances.map((instance) => {
        const status = input.statuses.find(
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
    // The gateway accepts the provider default without a catalog; Auto needs
    // every slot model actually discovered on this account.
    const catalog = yield* loadAgentGatewayProviderCatalog({
      provider: PROVIDER,
      discovery: input.discovery,
      availability,
      instanceId,
    });
    const discovered = catalog.available && catalog.models.length > 0;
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
        if (!discovered) return { slot: null, reasons: [`slot-unavailable:${slot}` as const] };
        const configured = claude.autoRouting.slots[slot];
        let candidate: ClaudeAutoPoolSlot = { slot, ...configured };
        if (!(yield* accepts(candidate.model, candidate.effort))) {
          const fallback =
            slot === "light" && configured.model === DEFAULT_SLOTS.light.model
              ? { ...candidate, ...LIGHT_FALLBACK }
              : null;
          if (!fallback || !(yield* accepts(fallback.model, fallback.effort))) {
            return { slot: null, reasons: [`slot-unavailable:${slot}` as const] };
          }
          candidate = fallback;
          reasons.push(`slot-fallback:${slot}`);
        }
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
