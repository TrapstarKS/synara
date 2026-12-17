import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { describe, expect, vi } from "vitest";

import { ServerSettingsService } from "../serverSettings";
import {
  makeSecretValueRegistry,
  SECRET_REDACTION,
  SecretValueRegistry,
  SecretValueRegistryLive,
} from "./secretValueRegistry";

// Fake values only; never real secrets.
const FAKE_SECRET = "fake-token-123456";
const FAKE_LONGER = `${FAKE_SECRET}-extended`;

describe("SecretValueRegistry", () => {
  it.effect("masks a registered value, longest first", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register(FAKE_SECRET);
      yield* registry.register(FAKE_LONGER);
      expect(registry.scrubKnownSecrets(`a ${FAKE_LONGER} b ${FAKE_SECRET} c`)).toBe(
        `a ${SECRET_REDACTION} b ${SECRET_REDACTION} c`,
      );
      expect(String(registry)).not.toContain(FAKE_SECRET);
      expect(JSON.stringify(registry)).not.toContain(FAKE_SECRET);
    }),
  );

  it("restores only the remaining mask lifetime and releases duplicate files separately", () => {
    vi.useFakeTimers();
    const { registry, clear } = makeSecretValueRegistry();
    try {
      const expired = registry.maskFile(FAKE_SECRET, 100);
      registry.maskFile(" " + FAKE_SECRET + " ", 250);
      const failed = registry.maskFile(FAKE_SECRET, 500);
      failed();
      vi.advanceTimersByTime(100);
      expired();
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(SECRET_REDACTION);
      vi.advanceTimersByTime(150);
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(FAKE_SECRET);
    } finally {
      clear();
      vi.useRealTimers();
    }
  });

  it.effect("leaves text without secrets identical", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register(FAKE_SECRET);
      const text = "plain output with no secret in it";
      expect(registry.scrubKnownSecrets(text)).toBe(text);
    }),
  );

  it.effect("ignores values shorter than 8 characters", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register("short");
      expect(registry.scrubKnownSecrets("a short word")).toBe("a short word");
    }),
  );

  it.effect("stops masking after the last unregister", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      yield* registry.register(FAKE_SECRET);
      yield* registry.register(FAKE_SECRET);
      yield* registry.unregister(FAKE_SECRET);
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(SECRET_REDACTION);
      yield* registry.unregister(FAKE_SECRET);
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(FAKE_SECRET);
    }),
  );

  it.effect("detects text ending with the start of a known value", () =>
    Effect.gen(function* () {
      const { registry } = makeSecretValueRegistry();
      expect(registry.endsWithSecretPrefix("ends with f")).toBe(false);
      yield* registry.register(FAKE_SECRET);
      expect(registry.endsWithSecretPrefix("ends with fake-tok")).toBe(true);
      expect(registry.endsWithSecretPrefix("ends with f")).toBe(true);
      expect(registry.endsWithSecretPrefix("plain words")).toBe(false);
      expect(registry.endsWithSecretPrefix(`${SECRET_REDACTION} done`)).toBe(false);
    }),
  );

  it("masks sensitive provider settings values and drops them when settings change", () => {
    const { registry, setSettingsValues } = makeSecretValueRegistry();
    const settings = (value: string) =>
      ({
        providerInstances: {
          codex: {
            environment: [
              { name: "API_KEY", value, sensitive: true },
              { name: "PLAIN", value: "not-a-secret-value", sensitive: false },
            ],
            config: { serverPassword: `${FAKE_SECRET}-pw` },
          },
        },
      }) as unknown as Parameters<typeof setSettingsValues>[0];
    setSettingsValues(settings(FAKE_SECRET));
    expect(registry.scrubKnownSecrets(`${FAKE_SECRET}-pw ${FAKE_SECRET} not-a-secret-value`)).toBe(
      `${SECRET_REDACTION} ${SECRET_REDACTION} not-a-secret-value`,
    );
    setSettingsValues(settings(""));
    expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(FAKE_SECRET);
  });

  it.effect("live layer follows sensitive settings", () =>
    Effect.gen(function* () {
      const registry = yield* SecretValueRegistry;
      const settings = yield* ServerSettingsService;
      yield* Effect.yieldNow;
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(FAKE_SECRET);
      yield* settings.updateSettings({
        providerInstances: {
          codex: {
            driver: "codex",
            environment: [{ name: "API_KEY", value: FAKE_SECRET, sensitive: true }],
          },
        },
      } as never);
      yield* Effect.yieldNow;
      expect(registry.scrubKnownSecrets(FAKE_SECRET)).toBe(SECRET_REDACTION);
    }).pipe(
      Effect.provide(
        SecretValueRegistryLive.pipe(Layer.provideMerge(ServerSettingsService.layerTest())),
      ),
    ),
  );
});
