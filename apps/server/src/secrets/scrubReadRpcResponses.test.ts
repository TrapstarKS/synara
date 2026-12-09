import { it } from "@effect/vitest";
import { ORCHESTRATION_WS_METHODS, WS_METHODS } from "@synara/contracts";
import { Effect, Stream } from "effect";
import { describe, expect } from "vitest";

import { withReadResponseSecretScrub } from "./scrubReadRpcResponses";
import { makeSecretValueRegistry, SECRET_REDACTION } from "./secretValueRegistry";

// Fake values only; never real secrets.
const FAKE_SECRET = "fake-token-123456";

const threadDetail = (text: string) => ({
  threadId: "thread-1",
  messages: [{ id: "m1", text, attachments: [] }],
  activities: [{ kind: "tool", payload: { output: text, exitCode: 0 } }],
  snapshotSequence: 7,
});

const makeHandlers = (text: string) => ({
  [ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]: () => Effect.succeed(threadDetail(text)),
  [ORCHESTRATION_WS_METHODS.subscribeThread]: () =>
    Stream.make({ kind: "snapshot", snapshot: threadDetail(text) }),
  [WS_METHODS.terminalOpen]: () => Effect.succeed({ history: `$ echo ${text}\n${text}\n` }),
  // Not a thread/terminal read: never rewritten.
  [WS_METHODS.serverGetSettings]: () => Effect.succeed({ value: text }),
});

describe("withReadResponseSecretScrub", () => {
  it.effect("redacts registered secret in thread read response", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register(FAKE_SECRET);
      const handlers = withReadResponseSecretScrub(
        makeHandlers(`key=${FAKE_SECRET}`),
        registry.scrubKnownSecrets,
      );

      const detail = yield* handlers[ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]();
      expect(JSON.stringify(detail)).not.toContain(FAKE_SECRET);
      expect(detail.messages[0]?.text).toBe(`key=${SECRET_REDACTION}`);
      expect(detail.activities[0]?.payload.output).toBe(`key=${SECRET_REDACTION}`);

      const streamed = yield* Stream.runCollect(
        handlers[ORCHESTRATION_WS_METHODS.subscribeThread](),
      );
      expect(JSON.stringify(Array.from(streamed))).not.toContain(FAKE_SECRET);

      const terminal = yield* handlers[WS_METHODS.terminalOpen]();
      expect(terminal.history).not.toContain(FAKE_SECRET);

      const settings = yield* handlers[WS_METHODS.serverGetSettings]();
      expect(settings.value).toContain(FAKE_SECRET);
    }),
  );

  it.effect("non-secret response unchanged", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register(FAKE_SECRET);
      const original = threadDetail("plain output with no secret");
      const handlers = withReadResponseSecretScrub(
        { [ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]: () => Effect.succeed(original) },
        registry.scrubKnownSecrets,
      );

      const detail = yield* handlers[ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot]();
      expect(detail).toBe(original);
      expect(JSON.stringify(detail)).toBe(
        JSON.stringify(threadDetail("plain output with no secret")),
      );
    }),
  );
});
