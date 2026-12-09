import { Effect, Layer, Queue } from "effect";

import {
  AgentGatewayScanSignal,
  type AgentGatewayScanSignalShape,
} from "../Services/AgentGatewayScanSignal.ts";

export const makeAgentGatewayScanSignal = Effect.gen(function* () {
  const wakeups = yield* Queue.sliding<void>(1);
  return {
    notify: Queue.offer(wakeups, undefined).pipe(Effect.asVoid),
    wait: Queue.take(wakeups),
  } satisfies AgentGatewayScanSignalShape;
});

export const AgentGatewayScanSignalLive = Layer.effect(
  AgentGatewayScanSignal,
  makeAgentGatewayScanSignal,
);
