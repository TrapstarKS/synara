import type { DecisionResolver } from "@synara/contracts";
import { assert, it } from "@effect/vitest";
import { Effect, Layer } from "effect";
import { vi } from "vitest";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  checkDecisionRate,
  checkResolverBudget,
  decisionCostNanoUsd,
  effectiveMonthlyCapUsd,
  estimateDecisionCostNanoUsd,
  requiresMonthlyCap,
} from "./budget.ts";
import { DecisionRepositoryLive } from "./Layers/DecisionRepository.ts";
import {
  DecisionRepository,
  type InsertDecisionRequestInput,
} from "./Services/DecisionRepository.ts";

const layer = it.layer(DecisionRepositoryLive.pipe(Layer.provideMerge(SqlitePersistenceMemory)));

const budgetCode = (error: { readonly _tag: string; readonly code?: string }) =>
  error._tag === "DecisionBudgetError" ? error.code : error._tag;

const NOW = new Date("2026-12-09T12:00:00.000Z");

const openai = (
  resolverId: string,
  monthlyCapUsd?: number,
): Pick<DecisionResolver, "resolverId" | "config" | "monthlyCapUsd"> =>
  ({
    resolverId,
    config: { kind: "openai", model: "gpt-x", pricePerMInput: 2, pricePerMOutput: 8 },
    ...(monthlyCapUsd === undefined ? {} : { monthlyCapUsd }),
  }) as unknown as Pick<DecisionResolver, "resolverId" | "config" | "monthlyCapUsd">;

const request = (
  id: string,
  overrides: Partial<InsertDecisionRequestInput> = {},
): InsertDecisionRequestInput => ({
  decisionId: id,
  projectId: "project-budget",
  callerKind: "agent",
  callerThreadId: "thread-1",
  callerAgentId: null,
  resolverId: "resolver-budget",
  type: "boolean",
  question: "Ship it?",
  spec: { type: "boolean", trueCriteria: "ready", falseCriteria: "not ready" },
  contextDigest: "0".repeat(64),
  status: "pending",
  idempotencyKey: null,
  deadlineAt: "2026-12-09T12:01:00.000Z",
  createdAt: "2026-12-09T11:30:00.000Z",
  ...overrides,
});

it("prices tokens and resolves caps per D-146", () => {
  const config = openai("r").config;
  // 1M input at $2 + 1M output at $8 = $10.
  assert.strictEqual(
    decisionCostNanoUsd(config, { inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    10_000_000_000,
  );
  // 8 chars / 4 = 2 tokens at $2/M = 4_000 nano-USD.
  assert.strictEqual(estimateDecisionCostNanoUsd(config, "abcd", "efgh"), 4_000);
  assert.isTrue(requiresMonthlyCap(config));
  assert.isTrue(requiresMonthlyCap({ kind: "custom-http", url: "https://x.test" }));
  assert.isFalse(
    requiresMonthlyCap({ kind: "openai", model: "free", pricePerMInput: 0, pricePerMOutput: 0 }),
  );
  assert.strictEqual(
    effectiveMonthlyCapUsd({ config: { kind: "jev", via: "typesafe", model: "m" } }),
    5,
  );
  assert.strictEqual(
    effectiveMonthlyCapUsd({
      config: { kind: "jev", via: "typesafe", model: "m" },
      monthlyCapUsd: 9,
    }),
    9,
  );
  assert.isNull(effectiveMonthlyCapUsd({ config: { kind: "human" } }));
});

layer("decision budget", (it) => {
  it.effect("a reached cap blocks before the fetch", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      yield* repo.insertRequest(request("d-cap", { resolverId: "r-cap" }));
      // $1 already spent this month against a $1 cap.
      yield* repo.resolveRequest({
        decisionId: "d-cap",
        status: "resolved",
        costNanoUsd: 1_000_000_000,
        inputTokens: 0,
        outputTokens: 0,
        resolvedAt: "2026-12-09T11:30:01.000Z",
      });
      // Last month's spend does not count.
      yield* repo.insertRequest(
        request("d-old", { resolverId: "r-cap", createdAt: "2026-11-30T23:59:59.000Z" }),
      );

      const fetch = vi.fn();
      const call = (cap: number) =>
        checkResolverBudget({ resolver: openai("r-cap", cap), question: "Ship?", now: NOW }).pipe(
          Effect.tap(() => Effect.sync(() => fetch())),
          Effect.flip,
        );

      const blocked = yield* call(1);
      assert.strictEqual(budgetCode(blocked), "budget_exceeded");
      assert.strictEqual(fetch.mock.calls.length, 0);

      const missingCap = yield* checkResolverBudget({
        resolver: openai("r-cap"),
        question: "Ship?",
        now: NOW,
      }).pipe(Effect.flip);
      assert.strictEqual(budgetCode(missingCap), "budget_exceeded");

      const estimate = yield* checkResolverBudget({
        resolver: openai("r-cap", 2),
        question: "Ship?",
        now: NOW,
      });
      assert.isAbove(estimate, 0);
    }),
  );

  it.effect("rate limits 30/h per thread and 300/day per project", () =>
    Effect.gen(function* () {
      const repo = yield* DecisionRepository;
      for (let i = 0; i < 30; i++) {
        yield* repo.insertRequest(
          request(`d-thread-${i}`, { projectId: "project-rate", callerThreadId: "thread-hot" }),
        );
      }
      // Outside the hour window.
      yield* repo.insertRequest(
        request("d-thread-old", {
          projectId: "project-rate",
          callerThreadId: "thread-cold",
          createdAt: "2026-12-09T10:00:00.000Z",
        }),
      );

      const hot = yield* checkDecisionRate({
        projectId: "project-rate",
        callerThreadId: "thread-hot",
        now: NOW,
      }).pipe(Effect.flip);
      assert.strictEqual(budgetCode(hot), "rate_limited");
      yield* checkDecisionRate({
        projectId: "project-rate",
        callerThreadId: "thread-cold",
        now: NOW,
      });
      yield* checkDecisionRate({ projectId: "project-rate", callerThreadId: null, now: NOW });

      for (let i = 0; i < 300; i++) {
        yield* repo.insertRequest(
          request(`d-proj-${i}`, {
            projectId: "project-day",
            callerThreadId: `thread-${i}`,
            createdAt: "2026-12-09T01:00:00.000Z",
          }),
        );
      }
      const day = yield* checkDecisionRate({
        projectId: "project-day",
        callerThreadId: "thread-new",
        now: NOW,
      }).pipe(Effect.flip);
      assert.strictEqual(budgetCode(day), "rate_limited");
    }),
  );
});
