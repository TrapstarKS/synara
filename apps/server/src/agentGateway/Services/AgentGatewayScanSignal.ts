import { Effect, ServiceMap } from "effect";

/**
 * Wakes the gateway scan early when a thread's turn settles, so waits resume
 * without waiting for the next one-second tick. The tick stays as the safety
 * net: a lost or early signal only costs latency, never a delivery.
 *
 * Signals coalesce: many notifications before the scan wakes run one pass.
 * Dispatch stays single because the scan runs on one fiber and every wait
 * dispatch goes through the repository compare-and-set.
 */
export interface AgentGatewayScanSignalShape {
  readonly notify: Effect.Effect<void>;
  /** Completes when a notification arrived since the last call. */
  readonly wait: Effect.Effect<void>;
}

export class AgentGatewayScanSignal extends ServiceMap.Service<
  AgentGatewayScanSignal,
  AgentGatewayScanSignalShape
>()("synara/agentGateway/Services/AgentGatewayScanSignal") {}
