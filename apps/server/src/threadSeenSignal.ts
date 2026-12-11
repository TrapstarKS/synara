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
// The newest read per thread, kept in memory so a client that was offline (a phone with the
// app in the background) learns reads it missed when it resubscribes. Bounded; the oldest
// entries are dropped first. A server restart clears it, like the signal itself.
const THREAD_SEEN_LATEST_LIMIT = 2000;

export const makeThreadSeenHub = () => {
  const pubsub = Effect.runSync(PubSub.sliding<ThreadSeenMessage>(THREAD_SEEN_BUFFER));
  const latest = new Map<string, OrchestrationThreadSeenSignal>();
  const remember = (signal: OrchestrationThreadSeenSignal) => {
    const previous = latest.get(signal.threadId);
    // The newest read wins, and the newest cleared notification rides along even when its
    // read is not newer: clearing a badge on a chat already read must still reach the rest.
    const seenAt =
      previous && Date.parse(previous.seenAt) >= Date.parse(signal.seenAt)
        ? previous.seenAt
        : signal.seenAt;
    const dismissedStatusKey = signal.dismissedStatusKey ?? previous?.dismissedStatusKey;
    if (
      previous &&
      previous.seenAt === seenAt &&
      previous.dismissedStatusKey === dismissedStatusKey
    ) {
      return;
    }
    latest.delete(signal.threadId); // Re-insert so the oldest read is evicted first.
    latest.set(signal.threadId, {
      kind: "thread-seen",
      threadId: signal.threadId,
      seenAt,
      ...(dismissedStatusKey ? { dismissedStatusKey } : {}),
    });
    if (latest.size > THREAD_SEEN_LATEST_LIMIT) {
      const oldest = latest.keys().next();
      if (!oldest.done) latest.delete(oldest.value);
    }
  };
  return {
    publish: (originClientId: number, input: OrchestrationMarkThreadSeenInput) =>
      Effect.suspend(() => {
        const signal: OrchestrationThreadSeenSignal = {
          kind: "thread-seen",
          threadId: input.threadId,
          seenAt: input.seenAt,
          ...(input.dismissedStatusKey ? { dismissedStatusKey: input.dismissedStatusKey } : {}),
        };
        if (Number.isFinite(Date.parse(signal.seenAt))) remember(signal);
        return PubSub.publish<ThreadSeenMessage>(pubsub, { originClientId, signal });
      }).pipe(Effect.asVoid),
    // Reads made while a subscriber was away. Applying one is idempotent: clients only
    // ever advance a thread's last visit.
    replay: (): ReadonlyArray<OrchestrationThreadSeenSignal> => [...latest.values()],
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
