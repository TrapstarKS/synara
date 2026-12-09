// FILE: threadSeenSignal.ts
// Purpose: Fans a transient "thread read" signal (#294) out to the other shell
//          subscribers. Nothing is persisted or sequenced: a client that is
//          offline when the signal fires simply never sees it.
// Exports: makeThreadSeenHub, threadSeenHub.

import type {
  OrchestrationMarkThreadSeenInput,
  OrchestrationThreadSeenSignal,
} from "@synara/contracts";
import { Effect, PubSub, Stream } from "effect";

interface ThreadSeenMessage {
  readonly originClientId: number;
  readonly signal: OrchestrationThreadSeenSignal;
}

// A slow subscriber drops its oldest signals instead of growing memory; a lost
// signal only leaves a thread unread until the user opens it there.
const THREAD_SEEN_BUFFER = 256;

export const makeThreadSeenHub = () => {
  const pubsub = Effect.runSync(PubSub.sliding<ThreadSeenMessage>(THREAD_SEEN_BUFFER));
  return {
    publish: (originClientId: number, input: OrchestrationMarkThreadSeenInput) =>
      PubSub.publish<ThreadSeenMessage>(pubsub, {
        originClientId,
        signal: { kind: "thread-seen", threadId: input.threadId, seenAt: input.seenAt },
      }).pipe(Effect.asVoid),
    // The sender already applied its own read, so it is not echoed back.
    subscribe: (clientId: number): Stream.Stream<OrchestrationThreadSeenSignal> =>
      Stream.fromPubSub(pubsub).pipe(
        Stream.filter((message) => message.originClientId !== clientId),
        Stream.map((message) => message.signal),
      ),
  };
};

// Process-wide so every RPC server instance in this process shares one fan-out.
export const threadSeenHub = makeThreadSeenHub();
