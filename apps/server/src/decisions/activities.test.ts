import {
  DecisionRequestedActivityPayload,
  DecisionSettledActivityPayload,
} from "@synara/contracts";
import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { decisionRequestedCommand, decisionSettledCommand } from "./activities.ts";
import { RECOMMENDATION_MODEL } from "./resolution.ts";
import type { DecisionRequestRecord } from "./Services/DecisionRepository.ts";

const pending = {
  decisionId: "dec-1",
  projectId: "p-1",
  callerKind: "agent",
  callerThreadId: "thread-1",
  question: "Which map?",
  spec: {
    type: "single_choice",
    options: [
      { id: "a", label: "Alpha" },
      { id: "b", label: "Beta" },
    ],
  },
  status: "pending",
  value: null,
  resolvedBy: null,
  recommendation: { type: "single_choice", optionId: "a" },
  createdAt: "2026-12-09T10:00:00.000Z",
  resolvedAt: null,
  deadlineAt: "2026-12-10T10:00:00.000Z",
} as unknown as DecisionRequestRecord;

describe("decision activities", () => {
  it("builds a deterministic, decodable request card with a cut context", () => {
    const command = decisionRequestedCommand(pending, { context: "x".repeat(900), why: "Safer" });
    expect(command?.commandId).toBe("decision:dec-1:requested");
    expect(command?.activity.id).toBe("decision-requested:dec-1");
    expect(command?.createdAt).toBe(pending.createdAt);
    const payload = Schema.decodeUnknownSync(DecisionRequestedActivityPayload)(
      command?.activity.payload,
    );
    expect(payload.context?.length).toBe(600);
    expect(payload.recommendation).toEqual({ type: "single_choice", optionId: "a" });
    expect(payload.why).toBe("Safer");
    expect(decisionRequestedCommand({ ...pending, callerThreadId: null }, {})).toBeNull();
  });

  it("settles per status and marks a recommendation used as a provisional answer", () => {
    expect(decisionSettledCommand(pending, "2026-12-09T11:00:00.000Z")).toBeNull();
    const provisional = {
      ...pending,
      status: "provisional",
      value: { type: "single_choice", optionId: "a" },
      resolvedBy: { kind: "human", resolverId: "r", model: RECOMMENDATION_MODEL },
      resolvedAt: "2026-12-10T10:00:30.000Z",
    } as unknown as DecisionRequestRecord;
    const command = decisionSettledCommand(provisional, "2026-12-11T00:00:00.000Z");
    expect(command?.commandId).toBe("decision:dec-1:settled:provisional");
    expect(command?.createdAt).toBe("2026-12-10T10:00:30.000Z");
    expect(
      Schema.decodeUnknownSync(DecisionSettledActivityPayload)(command?.activity.payload),
    ).toEqual({
      decisionId: "dec-1",
      status: "provisional",
      value: { type: "single_choice", optionId: "a" },
      resolvedByKind: "human",
      fromRecommendation: true,
    });
  });
});
