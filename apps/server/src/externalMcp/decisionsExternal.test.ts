import type { ExternalMcpCapability, ProjectId, ThreadId } from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { DecisionResolverRecord } from "../decisions/Services/DecisionRepository.ts";
import type {
  DecideHooks,
  DecisionRequester,
  DecisionResolutionShape,
} from "../decisions/Services/DecisionResolution.ts";
import { makeExternalDecisionTools } from "./decisionsExternal.ts";
import type { ExternalMcpVerifiedClient } from "./Services/ExternalMcpService.ts";

const PROJECT = "project-abc" as ProjectId;
const CARD_THREAD = "thread-card" as ThreadId;

const human = {
  resolverId: "resolver-human",
  name: "Owner",
  kind: "human",
  config: { kind: "human", botCardThreads: [{ projectId: PROJECT, threadId: CARD_THREAD }] },
  grant: { projectIds: [PROJECT], roles: ["solo"], bots: "bound" },
  enabled: true,
  state: "ready",
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
} as unknown as DecisionResolverRecord;

/** Calls synara_decide and returns the requester and hooks the engine received. */
const decideWith = async (cardThreadLive: boolean | undefined) => {
  const seen: { requester?: DecisionRequester; hooks?: DecideHooks | undefined } = {};
  const resolution: Pick<DecisionResolutionShape, "decide"> = {
    decide: (requester, _input, hooks) => {
      seen.requester = requester;
      seen.hooks = hooks;
      return Effect.die("stop after capture");
    },
  };
  const tools = makeExternalDecisionTools({
    externalMcp: { assertProject: () => Effect.void },
    repository: null,
    resolution,
    service: { resolversFor: () => Effect.succeed([human]) },
    ...(cardThreadLive === undefined
      ? {}
      : {
          cardThreadOf: (threadId: string, projectId: string) =>
            Effect.succeed(cardThreadLive && threadId === CARD_THREAD && projectId === PROJECT),
          onHumanPending: () => Effect.void,
        }),
  });
  const decide = tools.find((tool) => tool.definition.name === "synara_decide")!;
  await Effect.runPromise(
    decide
      .handler(
        {
          projectId: PROJECT,
          question: "Which map?",
          spec: {
            type: "single_choice",
            options: [
              { id: "a", label: "A" },
              { id: "b", label: "B" },
            ],
          },
        },
        {
          client: {
            integration: { integrationId: "int-1" },
            capabilities: new Set<ExternalMcpCapability>(["decisions:use"]),
          } as unknown as ExternalMcpVerifiedClient,
          caller: null,
          assertActive: () => Effect.void,
        },
      )
      .pipe(Effect.exit),
  );
  return seen;
};

describe("synara_decide card thread (DEC-21)", () => {
  it("routes a bot's human step to the owner's live card thread", async () => {
    const seen = await decideWith(true);
    expect(seen.requester).toMatchObject({
      kind: "bot",
      threadId: CARD_THREAD,
      humanReachable: true,
    });
    expect(seen.hooks?.onHumanPending).toBeTypeOf("function");
  });

  it("leaves the bot without a person when the thread is gone or unset", async () => {
    for (const live of [false, undefined]) {
      const seen = await decideWith(live);
      expect(seen.requester).toMatchObject({ threadId: null, humanReachable: false });
    }
  });
});
