import { describe, expect, it } from "vitest";
import {
  EXTERNAL_DIGEST_MAX_TURNS,
  ExternalThreadDigestResult,
  MessageId,
  ProjectId,
  ThreadId,
  type OrchestrationMessage,
  type OrchestrationThread,
} from "@synara/contracts";
import { Schema } from "effect";

import { buildExternalThreadDigest } from "./threadDigest.ts";

const HOME = "/Users/fake-owner";
const NOW = "2026-03-01T00:00:00.000Z";
const at = (minute: number) => `2026-03-01T00:${String(minute).padStart(2, "0")}:00.000Z`;

const message = (index: number, text: string, role: "user" | "assistant" | "system") =>
  ({
    id: MessageId.makeUnsafe(`m-${index}`),
    role,
    text,
    turnId: null,
    streaming: false,
    source: "native",
    createdAt: NOW,
    updatedAt: NOW,
  }) as OrchestrationMessage;

function makeThread(overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id: ThreadId.makeUnsafe("t-1"),
    projectId: ProjectId.makeUnsafe("p-1"),
    title: "Fix login",
    modelSelection: { provider: "codex", model: "gpt-secret-model" },
    envMode: "worktree",
    branch: "synara/secret-branch",
    worktreePath: `${HOME}/.synara/worktrees/abc`,
    pullRequests: [],
    session: null,
    latestTurn: null,
    messages: [],
    activities: [],
    createdAt: NOW,
    updatedAt: NOW,
    ...overrides,
  } as unknown as OrchestrationThread;
}

describe("buildExternalThreadDigest", () => {
  it("excludes paths, branch, env mode, PRs, provider and model", () => {
    const digest = buildExternalThreadDigest(
      makeThread({ messages: [message(0, `look at ${HOME}/repo/file.ts`, "user")] }),
      HOME,
    );
    const json = JSON.stringify(digest);
    for (const forbidden of [
      "worktreePath",
      "branch",
      "envMode",
      "pullRequests",
      "provider",
      "model",
      "secret",
      HOME,
    ]) {
      expect(json).not.toContain(forbidden);
    }
    expect(digest.untrusted).toBe(true);
    expect(digest.recentTurns).toEqual([{ role: "user", summary: "look at ~/…/file.ts" }]);
  });

  it("caps turns, summaries and lastError and matches the contract", () => {
    const messages = Array.from({ length: 30 }, (_, index) =>
      message(
        index,
        "x ".repeat(500),
        index % 3 === 2 ? "system" : index % 2 ? "assistant" : "user",
      ),
    );
    const digest = buildExternalThreadDigest(
      makeThread({
        messages,
        session: { status: "error", lastError: "boom ".repeat(200) } as never,
      }),
      HOME,
    );
    expect(digest.recentTurns).toHaveLength(EXTERNAL_DIGEST_MAX_TURNS);
    expect(digest.recentTurns.every((turn) => turn.summary.length <= 200)).toBe(true);
    expect(digest.lastError!.length).toBeLessThanOrEqual(300);
    expect(digest.state).toBe("error");
    expect(() => Schema.decodeUnknownSync(ExternalThreadDigestResult)(digest)).not.toThrow();
  });

  it("reports the blocking gate, approval before user input", () => {
    expect(
      buildExternalThreadDigest(
        makeThread({ hasPendingApprovals: true, hasPendingUserInput: true }),
        HOME,
      ).blocked,
    ).toBe("approval");
    expect(buildExternalThreadDigest(makeThread({ hasPendingUserInput: true }), HOME).blocked).toBe(
      "user-input",
    );
    expect(buildExternalThreadDigest(makeThread(), HOME).blocked).toBeNull();
  });

  it("keeps the original request and only the owner's later messages and stops", () => {
    const external = (id: string, text: string, minute: number) =>
      ({ ...message(minute, text, "user"), id, createdAt: at(minute) }) as OrchestrationMessage;
    const digest = buildExternalThreadDigest(
      makeThread({
        messages: [
          external("agent:abc:message", `Build the ${HOME}/kit ${"long ".repeat(600)}`, 0),
          { ...message(1, "working", "assistant"), createdAt: at(1) },
          external("external:def:message", "bot follow-up", 2),
          { ...external("m-coord", "coordinator note", 3), dispatchOrigin: "agent" },
          external("m-owner", "W25 is Serena's", 4),
        ],
        activities: [
          {
            id: "a-stop",
            kind: "turn.stop-requested",
            summary: "Stop requested",
            tone: "info",
            payload: { requestedBy: "user" },
            turnId: null,
            createdAt: at(5),
          },
        ] as unknown as OrchestrationThread["activities"],
      }),
      HOME,
    );
    expect(digest.originalRequest!.startsWith("Build the ~/…/kit long")).toBe(true);
    expect(digest.originalRequest!.length).toBeLessThanOrEqual(2_000);
    expect(digest.ownerInterventions).toEqual([
      { kind: "message", text: "W25 is Serena's", createdAt: at(4) },
      { kind: "stop", text: "Stop requested", createdAt: at(5) },
    ]);
    expect(digest.pendingQuestion).toBeNull();
    expect(() => Schema.decodeUnknownSync(ExternalThreadDigestResult)(digest)).not.toThrow();
  });

  it("shows the pending question and options only while blocked on user input", () => {
    const activities = [
      {
        id: "a-ask",
        kind: "user-input.requested",
        summary: "User input requested",
        tone: "info",
        payload: {
          requestId: "r-1",
          questions: [
            {
              id: "q",
              header: "Target",
              question: `Deploy from ${HOME}/app?`,
              options: [
                { label: "Yes", description: "go" },
                { label: "No", description: "stop" },
              ],
            },
          ],
        },
        turnId: null,
        createdAt: NOW,
      },
    ] as unknown as OrchestrationThread["activities"];
    expect(
      buildExternalThreadDigest(makeThread({ hasPendingUserInput: true, activities }), HOME)
        .pendingQuestion,
    ).toEqual({ text: "Deploy from ~/…/app?", options: ["Yes", "No"] });
    expect(buildExternalThreadDigest(makeThread({ activities }), HOME).pendingQuestion).toBeNull();
  });
});
