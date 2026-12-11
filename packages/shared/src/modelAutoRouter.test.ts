import { CLAUDE_AUTO_EFFORT_OPTIONS, type ClaudeAutoEffort } from "@synara/contracts";
import { describe, expect, it } from "vitest";
import {
  AutoPoolEmpty,
  CLAUDE_AUTO_SLOTS,
  type ClaudeAutoPool,
  type ClaudeAutoRouteInput,
  isClaudeAutoRouteUncertain,
  routeClaudeAutoTurn,
} from "./modelAutoRouter";

const POOL: ClaudeAutoPool = {
  light: { model: "claude-haiku-4-5", effort: "low", maxEffort: "medium" },
  standard: { model: "claude-sonnet-5", effort: "medium", maxEffort: "high" },
  heavy: { model: "claude-opus-5-5", effort: "high", maxEffort: "xhigh" },
};

const base = (overrides: Partial<ClaudeAutoRouteInput>): ClaudeAutoRouteInput => ({
  text: "",
  planMode: false,
  pool: POOL,
  usage: { fresh: false },
  reservePercent: 20,
  ...overrides,
});

const LONG = "Explique o fluxo de sessão do servidor em detalhes. ".repeat(100);

describe("routeClaudeAutoTurn", () => {
  it.each<[string, Partial<ClaudeAutoRouteInput>, string, string, readonly string[]]>([
    ["light keyword, short", { text: "renomear a função foo para bar" }, "light", "low", ["R5"]],
    ["light en", { text: "fix the typo in the README" }, "light", "low", ["R5"]],
    ["translate pt", { text: "traduzir esta mensagem para inglês" }, "light", "low", ["R5"]],
    [
      "plain request",
      { text: "adicione um botão de exportar no painel" },
      "standard",
      "medium",
      ["R6"],
    ],
    [
      "short with code block stays standard",
      { text: "formatar isto ```const a=1```" },
      "standard",
      "medium",
      ["R6"],
    ],
    [
      "short with attachment stays standard",
      { text: "resumir a imagem", attachmentCount: 1 },
      "standard",
      "medium",
      ["R6"],
    ],
    [
      "heavy keyword",
      { text: "debug this race in the reconnect path" },
      "heavy",
      "xhigh",
      ["R4", "R9"],
    ],
    ["heavy pt", { text: "planeje a migração do banco" }, "heavy", "high", ["R4"]],
    ["long text is heavy", { text: LONG }, "heavy", "high", ["R4"]],
    [
      "three files cited is heavy",
      { text: "update src/a.ts, src/b.ts and lib/c.tsx" },
      "heavy",
      "high",
      ["R4"],
    ],
    [
      "urls are not files",
      { text: "see https://x.dev/a/b and https://y.dev/c/d please" },
      "standard",
      "medium",
      ["R6"],
    ],
    [
      "goal requested is heavy",
      { text: "finish the export", deepWork: true },
      "heavy",
      "high",
      ["R4"],
    ],
    [
      "plan mode is heavy, effort high",
      { text: "rename x", planMode: true },
      "heavy",
      "high",
      ["R2"],
    ],
    [
      "explicit model in pool",
      { text: "use o haiku e corrija a arquitetura" },
      "light",
      "low",
      ["R1"],
    ],
    [
      "explicit model ignores usage reserve",
      { text: "use opus", usage: { fresh: true, remainingPercent: 1 } },
      "heavy",
      "high",
      ["R1"],
    ],
    [
      "usage under reserve steps down",
      { text: "debug the crash", usage: { fresh: true, remainingPercent: 15 } },
      "standard",
      "medium",
      ["R4", "R7"],
    ],
    [
      "usage under half reserve goes light",
      { text: "debug the crash", usage: { fresh: true, remainingPercent: 5 } },
      "light",
      "low",
      ["R4", "R7"],
    ],
    [
      "stale usage is ignored",
      { text: "debug the crash", usage: { fresh: false, remainingPercent: 1 } },
      "heavy",
      "high",
      ["R4"],
    ],
    [
      "sticky keeps the previous model and flags the heavier request",
      {
        text: "debug the auth flow",
        previous: { slot: "light", model: "claude-haiku-4-5", planMode: false },
      },
      "light",
      "low",
      ["R3", "R11"],
    ],
    [
      "sticky keeps the previous effort instead of raising it",
      {
        text: "debug this race in the reconnect path",
        previous: { slot: "standard", model: "claude-sonnet-5", planMode: false, effort: "medium" },
      },
      "standard",
      "medium",
      ["R3", "R11"],
    ],
    [
      "sticky keeps a raised previous effort on a plain follow-up",
      {
        text: "agora adicione um teste",
        previous: { slot: "standard", model: "claude-sonnet-5", planMode: false, effort: "high" },
      },
      "standard",
      "high",
      ["R3"],
    ],
    [
      "sticky on heavy has nothing stronger to suggest",
      {
        text: "debug the auth flow",
        previous: { slot: "heavy", model: "claude-opus-5-5", planMode: false, effort: "xhigh" },
      },
      "heavy",
      "xhigh",
      ["R3"],
    ],
    [
      "an active goal alone does not flag a sticky turn",
      {
        text: "continue",
        deepWork: true,
        previous: { slot: "standard", model: "claude-sonnet-5", planMode: false, effort: "medium" },
      },
      "standard",
      "medium",
      ["R3"],
    ],
    [
      "two failures step up a slot",
      {
        text: "try again",
        consecutiveFailures: 2,
        previous: { slot: "standard", model: "claude-sonnet-5", planMode: false },
      },
      "heavy",
      "xhigh",
      ["R3", "R9"],
    ],
    [
      "cold cache re-evaluates",
      {
        text: "debug the crash",
        cacheCold: true,
        previous: { slot: "light", model: "claude-haiku-4-5", planMode: false },
      },
      "heavy",
      "high",
      ["R4"],
    ],
    [
      "leaving plan mode re-evaluates",
      { text: "rename foo", previous: { slot: "heavy", model: "claude-opus-5-5", planMode: true } },
      "light",
      "low",
      ["R5"],
    ],
    [
      "previous model gone from the pool re-evaluates",
      { text: "rename foo", previous: { slot: "light", model: "claude-haiku-3", planMode: false } },
      "light",
      "low",
      ["R5"],
    ],
    [
      "context above 70% of haiku moves to a larger window",
      { text: "rename foo", contextTokens: 150_000 },
      "standard",
      "medium",
      ["R5", "R8"],
    ],
  ])("%s", (_name, overrides, slot, effort, reasons) => {
    const decision = routeClaudeAutoTurn(base(overrides));
    expect(decision.slot).toBe(slot);
    expect(decision.model).toBe(POOL[decision.slot]!.model);
    expect(decision.effort).toBe(effort);
    expect(decision.reasons).toEqual(reasons);
  });

  it("marks sticky decisions with the sticky source", () => {
    const decision = routeClaudeAutoTurn(
      base({
        text: "next",
        previous: { slot: "heavy", model: "claude-opus-5-5", planMode: false },
      }),
    );
    expect(decision.source).toBe("sticky");
    expect(decision.confidence).toBe(1);
  });

  it("falls to the nearest available slot", () => {
    const decision = routeClaudeAutoTurn(
      base({ text: "debug the crash", pool: { light: POOL.light!, standard: POOL.standard! } }),
    );
    expect(decision.slot).toBe("standard");
  });

  it("flags a single weak heavy signal as uncertain", () => {
    const decision = routeClaudeAutoTurn(base({ text: "debug the crash" }));
    expect(isClaudeAutoRouteUncertain(decision.confidence)).toBe(true);
    const strong = routeClaudeAutoTurn(base({ text: "debug the race in this migration" }));
    expect(isClaudeAutoRouteUncertain(strong.confidence)).toBe(false);
  });

  it("throws AutoPoolEmpty for an empty pool", () => {
    expect(() => routeClaudeAutoTurn(base({ text: "hi", pool: {} }))).toThrow(AutoPoolEmpty);
  });

  it("is deterministic", () => {
    const input = base({ text: "refactor src/a.ts and src/b.ts", contextTokens: 10_000 });
    expect(routeClaudeAutoTurn(input)).toEqual(routeClaudeAutoTurn(input));
  });

  it("always answers inside the pool and below max (property)", () => {
    // Seeded LCG keeps the property run reproducible.
    let seed = 42;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
    const models = ["claude-haiku-4-5", "claude-sonnet-5", "claude-opus-5-5", "claude-fable-5-1"];
    const texts = [
      "",
      "use opus",
      "usar o fable",
      "debug the race",
      "renomear foo",
      LONG,
      "ultrathink max ultracode",
      "use gpt-5",
    ];
    for (let i = 0; i < 2_000; i += 1) {
      const pool: ClaudeAutoPool = {};
      for (const slot of CLAUDE_AUTO_SLOTS) {
        if (rand() < 0.6) {
          pool[slot] = {
            model: pick(models),
            effort: pick(CLAUDE_AUTO_EFFORT_OPTIONS),
            maxEffort: pick(CLAUDE_AUTO_EFFORT_OPTIONS),
          };
        }
      }
      const input = base({
        text: pick(texts),
        pool,
        planMode: rand() < 0.3,
        deepWork: rand() < 0.2,
        consecutiveFailures: Math.floor(rand() * 4),
        cacheCold: rand() < 0.3,
        contextTokens: rand() < 0.5 ? Math.floor(rand() * 1_200_000) : undefined,
        usage: { fresh: rand() < 0.5, remainingPercent: Math.floor(rand() * 101) },
        previous:
          rand() < 0.5
            ? { slot: pick(CLAUDE_AUTO_SLOTS), model: pick(models), planMode: rand() < 0.5 }
            : undefined,
      });
      if (!CLAUDE_AUTO_SLOTS.some((slot) => pool[slot])) {
        expect(() => routeClaudeAutoTurn(input)).toThrow(AutoPoolEmpty);
        continue;
      }
      const decision = routeClaudeAutoTurn(input);
      expect(pool[decision.slot]?.model).toBe(decision.model);
      expect(CLAUDE_AUTO_EFFORT_OPTIONS).toContain(decision.effort satisfies ClaudeAutoEffort);
      expect(["max", "ultracode", "ultrathink"]).not.toContain(decision.effort);
      expect(decision.confidence).toBeGreaterThanOrEqual(0);
      expect(decision.confidence).toBeLessThanOrEqual(1);
    }
  });
});

// Basic is the optional cheapest tier: Basic < Light < Standard < Heavy.
const BASIC_POOL: ClaudeAutoPool = {
  basic: { model: "claude-haiku-5-5", effort: "low", maxEffort: "low" },
  light: { model: "claude-opus-5-5", effort: "low", maxEffort: "medium" },
  standard: POOL.standard!,
  heavy: POOL.heavy!,
};

describe("routeClaudeAutoTurn with a Basic slot", () => {
  it("orders the slots cheapest first", () => {
    expect(CLAUDE_AUTO_SLOTS).toEqual(["basic", "light", "standard", "heavy"]);
  });

  it.each<[string, string]>([
    ["run the typecheck", "run a check"],
    ["rode o typecheck e o lint", "run checks, pt"],
    ["execute the tests", "run tests"],
    ["where is the session store defined?", "locate"],
    ["find usages of routeClaudeAutoTurn", "search"],
    ["show me the contents of package.json", "read"],
    ["mostra o arquivo de configuracao", "read, pt"],
    ["how many test files are there?", "count"],
  ])("routes %s to Basic (%s)", (text) => {
    const decision = routeClaudeAutoTurn(base({ text, pool: BASIC_POOL }));
    expect(decision.slot).toBe("basic");
    expect(decision.model).toBe("claude-haiku-5-5");
    expect(decision.reasons).toEqual(["R10"]);
    expect(decision.confidence).toBeGreaterThan(0.6);
    expect(isClaudeAutoRouteUncertain(decision.confidence)).toBe(false);
  });

  it("prefers Light when Basic is not clearly ahead", () => {
    // "list" is also a Light keyword: Basic ties with Light, so the rules stay on Light
    // and leave the call to the optional judge (uncertain confidence).
    const decision = routeClaudeAutoTurn(
      base({ text: "list the files in src/server", pool: BASIC_POOL }),
    );
    expect(decision.slot).toBe("light");
    expect(decision.reasons).toEqual(["R5"]);
    expect(isClaudeAutoRouteUncertain(decision.confidence)).toBe(true);
  });

  it.each([
    "run the tests and fix the failures",
    "find where foo is defined and rename it",
    "search the repo and explain why the build is slow",
    "run the typecheck and commit",
    "rode os testes e corrija o que falhar",
    "show me the config and update the port",
  ])("never sends %s to Basic (change or reasoning intent)", (text) => {
    const decision = routeClaudeAutoTurn(base({ text, pool: BASIC_POOL }));
    expect(decision.slot).not.toBe("basic");
  });

  it("keeps long, attached and code-bearing requests off Basic", () => {
    const long = `run the typecheck ${"and report every package result carefully ".repeat(8)}`;
    expect(routeClaudeAutoTurn(base({ text: long, pool: BASIC_POOL })).slot).not.toBe("basic");
    expect(
      routeClaudeAutoTurn(base({ text: "run the typecheck", attachmentCount: 1, pool: BASIC_POOL }))
        .slot,
    ).not.toBe("basic");
    expect(
      routeClaudeAutoTurn(
        base({ text: "run the typecheck ```bun run typecheck```", pool: BASIC_POOL }),
      ).slot,
    ).not.toBe("basic");
  });

  it("never lets heavy signals, plan mode or a goal reach Basic", () => {
    expect(
      routeClaudeAutoTurn(base({ text: "run the typecheck", planMode: true, pool: BASIC_POOL }))
        .slot,
    ).toBe("heavy");
    expect(
      routeClaudeAutoTurn(base({ text: "run the typecheck", deepWork: true, pool: BASIC_POOL }))
        .slot,
    ).toBe("heavy");
    expect(
      routeClaudeAutoTurn(base({ text: "find the race in the migration", pool: BASIC_POOL })).slot,
    ).toBe("heavy");
  });

  it("does not use Basic when the slot is unset: the same decision as before Basic existed", () => {
    for (const text of ["run the typecheck", "where is the session store defined?", "list files"]) {
      const withoutBasic = routeClaudeAutoTurn(base({ text, pool: POOL }));
      expect(withoutBasic.slot).not.toBe("basic");
      expect(withoutBasic.reasons).not.toContain("R10");
    }
    const decision = routeClaudeAutoTurn(base({ text: "run the typecheck", pool: POOL }));
    expect(decision).toMatchObject({ slot: "standard", reasons: ["R6"] });
  });

  it("steps down through Basic under the usage reserve", () => {
    const route = (text: string, remainingPercent: number, pool = BASIC_POOL) =>
      routeClaudeAutoTurn(base({ text, pool, usage: { fresh: true, remainingPercent } }));
    // Under the reserve: one step. Heavy -> Standard -> Light -> Basic.
    expect(route("debug the crash", 15).slot).toBe("standard");
    expect(route("rename foo", 15).slot).toBe("basic");
    expect(route("add a export button to the panel", 15).slot).toBe("light");
    // Under half the reserve: two steps. Heavy -> Light, Standard and Light -> Basic.
    expect(route("debug the crash", 5).slot).toBe("light");
    expect(route("add a export button to the panel", 5).slot).toBe("basic");
    expect(route("rename foo", 5)).toMatchObject({ slot: "basic", reasons: ["R5", "R7"] });
    // Without Basic the chain stops at Light, as before.
    expect(route("rename foo", 5, POOL)).toMatchObject({ slot: "light", reasons: ["R5"] });
    expect(route("debug the crash", 5, POOL).slot).toBe("light");
    expect(route("add a export button to the panel", 5, POOL).slot).toBe("light");
  });

  it("falls to Light, not Standard, when Basic is wanted but unavailable", () => {
    const { basic: _basic, ...withoutBasic } = BASIC_POOL;
    expect(routeClaudeAutoTurn(base({ text: "run the typecheck", pool: withoutBasic })).slot).toBe(
      "standard",
    );
    const decision = routeClaudeAutoTurn(
      base({
        text: "rename foo",
        pool: withoutBasic,
        usage: { fresh: true, remainingPercent: 5 },
      }),
    );
    expect(decision.slot).toBe("light");
  });

  it("keeps a sticky Basic decision only while Basic stays in the pool", () => {
    const previous = { slot: "basic", model: "claude-haiku-5-5", planMode: false } as const;
    expect(routeClaudeAutoTurn(base({ text: "next", pool: BASIC_POOL, previous }))).toMatchObject({
      slot: "basic",
      source: "sticky",
    });
    const { basic: _basic, ...withoutBasic } = BASIC_POOL;
    expect(routeClaudeAutoTurn(base({ text: "next", pool: withoutBasic, previous })).slot).not.toBe(
      "basic",
    );
  });

  it("steps up from Basic after repeated failures", () => {
    const decision = routeClaudeAutoTurn(
      base({
        text: "try again",
        pool: BASIC_POOL,
        consecutiveFailures: 2,
        previous: { slot: "basic", model: "claude-haiku-5-5", planMode: false },
      }),
    );
    expect(decision.slot).toBe("light");
    // R9: the failures also raise the effort inside Light's range.
    expect(decision.reasons).toEqual(["R3", "R9"]);
  });
});
