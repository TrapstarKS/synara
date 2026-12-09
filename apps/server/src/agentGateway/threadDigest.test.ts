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
});
