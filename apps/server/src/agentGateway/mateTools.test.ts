import { describe, expect, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@synara/contracts";
import { Effect } from "effect";

import { syncServerMatesSetting } from "../mates/matesGate.ts";
import { MateServiceError, type MateServiceShape } from "../mates/Services/MateService.ts";
import { makeMateTools } from "./mateTools.ts";
import type { McpToolCallResult } from "./protocol.ts";
import type { ToolContext } from "./toolRuntime.ts";

const context = {
  callerThreadId: "thread-mate",
  callerTurnId: "turn-1",
  jsonRpcRequestId: 1,
} as unknown as ToolContext;

const toolsWith = (resolveCaller: MateServiceShape["resolveCaller"]) =>
  makeMateTools({ mates: { resolveCaller } as unknown as MateServiceShape });

const PROPOSE = "synara_mate_propose";

/** Switches `mates.enabled` as a server start with that settings.json would. */
const setMates = (enabled: boolean) =>
  syncServerMatesSetting({
    start: Effect.void,
    getSettings: Effect.succeed({ ...DEFAULT_SERVER_SETTINGS, mates: { enabled } }),
  });

const textOf = (result: McpToolCallResult) =>
  result.content.map((entry) => (entry.type === "text" ? entry.text : "")).join("");

describe("SynMate gateway tools", () => {
  it.effect("a mate chat locked by the Alto gate is told SUBSCRIPTION_REQUIRED", () =>
    Effect.gen(function* () {
      const tools = toolsWith(() =>
        Effect.fail(
          new MateServiceError({
            message: "Mates require an active Synara Alto (Pro) subscription.",
            code: "subscription-required",
          }),
        ),
      );
      for (const tool of tools) {
        const result = yield* tool.handler({}, context);
        expect(result.isError, tool.definition.name).toBe(true);
        expect(textOf(result), tool.definition.name).toContain("SUBSCRIPTION_REQUIRED");
        expect(yield* tool.advertisedTo!(context), tool.definition.name).toBe(false);
      }
    }),
  );

  it.effect("any other chat is told the tools are for mate chats only", () =>
    Effect.gen(function* () {
      const tools = toolsWith(() => Effect.succeed(null));
      for (const tool of tools.filter((entry) => entry.definition.name !== PROPOSE)) {
        const result = yield* tool.handler({}, context);
        expect(textOf(result), tool.definition.name).toBe("Only mate chats can use this tool.");
        expect(yield* tool.advertisedTo!(context), tool.definition.name).toBe(false);
      }
    }),
  );

  it.effect("with Mates off, another chat is neither offered nor served a mate proposal", () =>
    Effect.gen(function* () {
      const propose = toolsWith(() => Effect.succeed(null)).find(
        (tool) => tool.definition.name === PROPOSE,
      )!;
      expect(yield* propose.advertisedTo!(context)).toBe(false);
      const result = yield* propose.handler({ name: "Reviewer", role: "Reviews" }, context);
      expect(result.isError).toBe(true);
      expect(textOf(result)).toContain("Mates are off");
    }),
  );

  it.effect("with Mates on, any chat proposes a mate as a card in its own thread", () =>
    Effect.gen(function* () {
      yield* setMates(true);
      try {
        const proposed: Array<Parameters<MateServiceShape["propose"]>[0]> = [];
        const tools = makeMateTools({
          mates: {
            resolveCaller: () => Effect.succeed(null),
            propose: (input: Parameters<MateServiceShape["propose"]>[0]) => {
              proposed.push(input);
              return Effect.succeed({
                cardId: "card-1",
                draft: { ...input.draft, modelSelection: { provider: "codex", model: "gpt-5.5" } },
              });
            },
          } as unknown as MateServiceShape,
        });
        const propose = tools.find((tool) => tool.definition.name === PROPOSE)!;
        expect(yield* propose.advertisedTo!(context)).toBe(true);
        const result = yield* propose.handler(
          {
            name: "Reviewer",
            role: "Reviews pull requests",
            instructions: "Read each diff.",
            mascot: { shape: "star", color: "#8b5cf6" },
            taskModel: { provider: "claudeAgent", model: "claude-sonnet-5-5" },
            autonomy: "ask",
          },
          { ...context, assertCallerTurnActive: () => Effect.void } as unknown as ToolContext,
        );
        expect(result.isError ?? false).toBe(false);
        expect(textOf(result)).toContain("card-1");
        expect(proposed).toHaveLength(1);
        expect(proposed[0]?.caller).toBeNull();
        expect(proposed[0]?.threadId).toBe("thread-mate");
        expect(proposed[0]?.draft).toMatchObject({
          name: "Reviewer",
          mascot: { shape: "star", color: "#8b5cf6" },
          taskModelSelection: { provider: "claudeAgent", model: "claude-sonnet-5-5" },
          autonomy: "ask",
          scope: { projects: "all", paths: [] },
        });
      } finally {
        yield* setMates(false);
      }
    }),
  );
});
