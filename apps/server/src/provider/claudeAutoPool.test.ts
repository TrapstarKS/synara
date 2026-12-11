import { assert, describe, it } from "@effect/vitest";
import {
  ServerSettings,
  type ProviderModelDescriptor,
  type ServerProviderStatus,
  type ServerProviderUsageSnapshot,
} from "@synara/contracts";
import { Effect, Schema } from "effect";

import {
  keepPreviousClaudeAutoModel,
  resolveClaudeAutoPool,
  withClaudeAutoAvailability,
} from "./claudeAutoPool.ts";
import type { ProviderDiscoveryServiceShape } from "./Services/ProviderDiscoveryService.ts";

const NOW = Date.parse("2026-12-08T12:00:00.000Z");
const EFFORTS = ["low", "medium", "high", "xhigh"].map((value) => ({ value, label: value }));

const model = (slug: string): ProviderModelDescriptor => ({
  slug,
  name: slug,
  supportedReasoningEfforts: EFFORTS,
});

const discoveryWith = (slugs: ReadonlyArray<string>, seen: string[] = []) =>
  ({
    listModels: ({ instanceId }: { instanceId?: string }) => {
      seen.push(instanceId ?? "");
      return Effect.succeed({ source: "test", models: slugs.map(model) });
    },
  }) as unknown as ProviderDiscoveryServiceShape;

const ALL = ["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5-5", "claude-fable-5-2"];

const settings = (input: Record<string, unknown> = {}) =>
  Schema.decodeSync(ServerSettings)(input as never);

const status = (instanceId = "claudeAgent"): ServerProviderStatus =>
  ({
    provider: "claudeAgent",
    driver: "claudeAgent",
    instanceId,
    status: "ready",
    available: true,
    authStatus: "authenticated",
    checkedAt: "2026-12-08T12:00:00.000Z",
  }) as ServerProviderStatus;

const snapshot = (
  updatedAt: string,
  usedPercent: number,
  instanceId?: string,
): ServerProviderUsageSnapshot =>
  ({
    provider: "claudeAgent",
    ...(instanceId ? { instanceId } : {}),
    updatedAt,
    limits: [{ window: "5h", usedPercent }],
    usageLines: [],
    source: "test",
  }) as unknown as ServerProviderUsageSnapshot;

const resolve = (
  input: Partial<Parameters<typeof resolveClaudeAutoPool>[0]> & {
    readonly slugs?: ReadonlyArray<string>;
  },
) =>
  resolveClaudeAutoPool({
    instanceId: "claudeAgent",
    settings: settings(),
    statuses: [status()],
    discovery: discoveryWith(input.slugs ?? ALL),
    nowMs: NOW,
    ...input,
  });

describe("resolveClaudeAutoPool", () => {
  it.effect("keeps every discovered slot with its configured effort range", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({});
      assert.deepStrictEqual(pool.slots, [
        { slot: "light", model: "claude-haiku-4-5", effort: "low", maxEffort: "medium" },
        { slot: "standard", model: "claude-sonnet-5", effort: "medium", maxEffort: "high" },
        { slot: "heavy", model: "claude-opus-5-5", effort: "high", maxEffort: "xhigh" },
      ]);
      assert.deepStrictEqual(pool.reasons, []);
    }),
  );

  it.effect("slot missing from discovery is excluded with reason", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({ slugs: ["claude-haiku-4-5", "claude-sonnet-5"] });
      assert.deepStrictEqual(
        pool.slots.map((slot) => slot.slot),
        ["light", "standard"],
      );
      assert.deepStrictEqual(pool.reasons, ["slot-unavailable:heavy"]);
    }),
  );

  it.effect("never adds a model outside slots", () =>
    Effect.gen(function* () {
      const custom = settings({
        providers: {
          claudeAgent: {
            autoRouting: { slots: { light: { model: "claude-haiku-9" }, heavy: { model: "x" } } },
          },
        },
      });
      // Discovery lists extra models; only the configured standard slot survives.
      const pool = yield* resolve({ settings: custom });
      assert.deepStrictEqual(
        pool.slots.map((slot) => slot.model),
        ["claude-sonnet-5"],
      );
      assert.deepStrictEqual(pool.reasons, ["slot-unavailable:light", "slot-unavailable:heavy"]);
    }),
  );

  it.effect("falls back to Sonnet 5 low for the default light slot without Haiku", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({ slugs: ["claude-sonnet-5", "claude-opus-5-5"] });
      assert.deepStrictEqual(pool.slots[0], {
        slot: "light",
        model: "claude-sonnet-5",
        effort: "low",
        maxEffort: "medium",
      });
      assert.deepStrictEqual(pool.reasons, ["slot-fallback:light"]);
    }),
  );

  it.effect("default slots follow the account's family aliases when their model is gone", () =>
    Effect.gen(function* () {
      // An account on a newer generation lists only aliases resolved to new ids.
      const aliases: Record<string, string> = {
        default: "claude-opus-5-5",
        opus: "claude-opus-5-5",
        sonnet: "claude-sonnet-5-5",
        haiku: "claude-haiku-5-5",
      };
      const discovery = {
        listModels: () =>
          Effect.succeed({
            source: "test",
            models: Object.entries(aliases).map(([slug, resolvedModel]) =>
              Object.assign(model(slug), { resolvedModel }),
            ),
          }),
      } as unknown as ProviderDiscoveryServiceShape;
      const pool = yield* resolve({ discovery });
      assert.deepStrictEqual(pool.slots, [
        { slot: "light", model: "claude-haiku-5-5", effort: "low", maxEffort: "medium" },
        { slot: "standard", model: "claude-sonnet-5-5", effort: "medium", maxEffort: "high" },
        { slot: "heavy", model: "claude-opus-5-5", effort: "high", maxEffort: "xhigh" },
      ]);
      assert.deepStrictEqual(pool.reasons, ["slot-fallback:light", "slot-fallback:standard"]);

      // A model the user picked is never replaced by the alias.
      const picked = yield* resolve({
        discovery,
        settings: settings({
          providers: {
            claudeAgent: { autoRouting: { slots: { standard: { model: "claude-sonnet-4-6" } } } },
          },
        }),
      });
      assert.deepStrictEqual(
        picked.slots.map((slot) => slot.model),
        ["claude-haiku-5-5", "claude-opus-5-5"],
      );
      assert.deepStrictEqual(picked.reasons, ["slot-fallback:light", "slot-unavailable:standard"]);
    }),
  );

  it.effect("an unset Basic slot is not in the pool and is not reported unavailable", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({});
      assert.isFalse(pool.slots.some((slot) => slot.slot === "basic"));
      assert.deepStrictEqual(pool.reasons, []);
      // A saved file from before Basic existed decodes without it.
      assert.isUndefined(settings().providers.claudeAgent.autoRouting.slots.basic);
    }),
  );

  it.effect("a configured Basic slot leads the pool, cheapest first", () =>
    Effect.gen(function* () {
      const custom = settings({
        providers: {
          claudeAgent: {
            autoRouting: {
              slots: {
                basic: { model: "claude-haiku-5-5" },
                light: { model: "claude-opus-5-5", effort: "low", maxEffort: "medium" },
              },
            },
          },
        },
      });
      const pool = yield* resolve({ settings: custom, slugs: [...ALL, "claude-haiku-5-5"] });
      assert.deepStrictEqual(
        pool.slots.map((slot) => [slot.slot, slot.model]),
        [
          ["basic", "claude-haiku-5-5"],
          ["light", "claude-opus-5-5"],
          ["standard", "claude-sonnet-5"],
          ["heavy", "claude-opus-5-5"],
        ],
      );
      assert.deepStrictEqual(pool.slots[0], {
        slot: "basic",
        model: "claude-haiku-5-5",
        effort: "low",
        maxEffort: "low",
      });
    }),
  );

  it.effect("a Basic model the account does not list is excluded and never falls back", () =>
    Effect.gen(function* () {
      const custom = settings({
        providers: {
          claudeAgent: { autoRouting: { slots: { basic: { model: "claude-haiku-9" } } } },
        },
      });
      const pool = yield* resolve({ settings: custom });
      assert.deepStrictEqual(
        pool.slots.map((slot) => slot.slot),
        ["light", "standard", "heavy"],
      );
      assert.deepStrictEqual(pool.reasons, ["slot-unavailable:basic"]);
    }),
  );

  it.effect("an empty catalog yields an empty pool instead of the provider default", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({ slugs: [] });
      assert.deepStrictEqual(pool.slots, []);
    }),
  );

  it.effect("disabled instance yields empty pool", () =>
    Effect.gen(function* () {
      const disabledProvider = yield* resolve({
        settings: settings({ providers: { claudeAgent: { enabled: false } } }),
      });
      assert.deepStrictEqual(disabledProvider.slots, []);
      assert.deepStrictEqual(disabledProvider.reasons, ["provider-disabled"]);

      const seen: string[] = [];
      const disabledInstance = yield* resolve({
        instanceId: "claude_work",
        settings: settings({
          providerInstances: { claude_work: { driver: "claudeAgent", enabled: false } },
        }),
        discovery: discoveryWith(ALL, seen),
      });
      assert.deepStrictEqual(disabledInstance.slots, []);
      assert.deepStrictEqual(disabledInstance.reasons, ["instance-disabled"]);
      assert.deepStrictEqual(seen, []);
    }),
  );

  it.effect("only discovers models on the requested instance", () =>
    Effect.gen(function* () {
      const seen: string[] = [];
      yield* resolve({
        instanceId: "claude_work",
        settings: settings({
          providerInstances: { claude_work: { driver: "claudeAgent", enabled: true } },
        }),
        statuses: [status(), status("claude_work")],
        discovery: discoveryWith(ALL, seen),
      });
      assert.ok(seen.length > 0);
      assert.ok(seen.every((instanceId) => instanceId === "claude_work"));
    }),
  );

  it.effect("fresh usage reports the tightest remaining window", () =>
    Effect.gen(function* () {
      const pool = yield* resolve({ usageSnapshot: snapshot("2026-12-08T11:59:00.000Z", 85) });
      assert.deepStrictEqual(pool.usage, { remainingPercent: 15, fresh: true });
    }),
  );

  it.effect("stale usage is ignored", () =>
    Effect.gen(function* () {
      const stale = yield* resolve({ usageSnapshot: snapshot("2026-12-08T11:00:00.000Z", 95) });
      assert.deepStrictEqual(stale.usage, { fresh: false });
      const missing = yield* resolve({});
      assert.deepStrictEqual(missing.usage, { fresh: false });
      const otherAccount = yield* resolve({
        usageSnapshot: snapshot("2026-12-08T11:59:00.000Z", 95, "claude_work"),
      });
      assert.deepStrictEqual(otherAccount.usage, { fresh: false });
    }),
  );
});

describe("keepPreviousClaudeAutoModel", () => {
  const keep = (
    previous: Parameters<typeof keepPreviousClaudeAutoModel>[0]["previous"],
    slugs: ReadonlyArray<string> = ALL,
  ) =>
    Effect.gen(function* () {
      const pool = yield* resolve({ slugs });
      const kept = yield* keepPreviousClaudeAutoModel({
        pool,
        previous,
        settings: settings(),
        statuses: [status()],
        discovery: discoveryWith(slugs),
      });
      return { pool, kept };
    });

  it.effect("leaves the pool alone while the previous model is still in its slot", () =>
    Effect.gen(function* () {
      const { pool, kept } = yield* keep({
        slot: "standard",
        model: "claude-sonnet-5",
        effort: "high",
      });
      assert.strictEqual(kept, pool);
    }),
  );

  it.effect("puts a model that left its slot back while the account still runs it", () =>
    Effect.gen(function* () {
      const { kept } = yield* keep({ slot: "light", model: "claude-sonnet-5", effort: "high" });
      assert.deepStrictEqual(kept.slots, [
        { slot: "light", model: "claude-sonnet-5", effort: "low", maxEffort: "high" },
        { slot: "standard", model: "claude-sonnet-5", effort: "medium", maxEffort: "high" },
        { slot: "heavy", model: "claude-opus-5-5", effort: "high", maxEffort: "xhigh" },
      ]);
    }),
  );

  it.effect("restores a slot that dropped out of the pool in slot order", () =>
    Effect.gen(function* () {
      const { kept } = yield* keep({ slot: "basic", model: "claude-haiku-4-5", effort: "xhigh" });
      assert.deepStrictEqual(kept.slots[0], {
        slot: "basic",
        model: "claude-haiku-4-5",
        effort: "xhigh",
        maxEffort: "xhigh",
      });
      assert.strictEqual(kept.slots.length, 4);
    }),
  );

  it.effect("routes again when the account no longer runs the previous model", () =>
    Effect.gen(function* () {
      const { pool, kept } = yield* keep(
        { slot: "light", model: "claude-haiku-5-5", effort: "low" },
        ALL,
      );
      assert.strictEqual(kept, pool);
    }),
  );
});

describe("withClaudeAutoAvailability", () => {
  it.effect("stamps Claude statuses and leaves other providers untouched", () =>
    Effect.gen(function* () {
      const codex = { ...status(), provider: "codex", driver: "codex", instanceId: "codex" };
      const [claude, other] = yield* withClaudeAutoAvailability({
        statuses: [status(), codex as ServerProviderStatus],
        settings: settings(),
        discovery: discoveryWith([]),
      });
      assert.strictEqual(claude?.autoAvailable, false);
      assert.strictEqual(other?.autoAvailable, undefined);
    }),
  );
});
