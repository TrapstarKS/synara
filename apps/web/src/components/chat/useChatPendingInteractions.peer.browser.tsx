// A paired computer answers the owner's pending questions and approvals through the peer relay,
// never as a chat message and never on this window's own server.
import {
  ApprovalRequestId,
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  ThreadId,
  TurnId,
} from "@synara/contracts";
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

import { resetComposerDraftStore } from "../../composerDraftStoreTestFixtures";
import type { EnvironmentApi } from "../../lib/peers/environmentApi";
import { makeActivity, makeThread } from "../../storeTestFixtures";
import type { Thread } from "../../types";
import { useChatPendingInteractions } from "./useChatPendingInteractions";

const retryPeerThreadDetailSync = vi.hoisted(() => vi.fn());
vi.mock("~/lib/peers/PeerEnvironmentSubscriptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/peers/PeerEnvironmentSubscriptions")>()),
  retryPeerThreadDetailSync,
}));

const environmentId = EnvironmentId.makeUnsafe("env-mac");
const threadId = ThreadId.makeUnsafe("peer-question-thread");
const turnId = TurnId.makeUnsafe("peer-question-turn");
const questionId = ApprovalRequestId.makeUnsafe("peer-question");
const approvalId = ApprovalRequestId.makeUnsafe("peer-approval");
const createdAt = "2026-12-10T10:00:00.000Z";

const request = vi.fn(async (_method: string, _params?: unknown) => ({ sequence: 1 }));
const peerApi = {
  kind: "peer",
  environmentId,
  readNativeApi: () => undefined,
  request,
  subscribe: vi.fn(),
  onStateChange: vi.fn(),
} as unknown as EnvironmentApi;

beforeEach(() => {
  request.mockImplementation(async () => ({ sequence: 1 }));
});

afterEach(() => {
  vi.clearAllMocks();
  resetComposerDraftStore();
});

function peerThread(kind: "question" | "approval"): Thread {
  return makeThread({
    id: threadId,
    session: {
      provider: "claudeAgent",
      status: "running",
      orchestrationStatus: "running",
      activeTurnId: turnId,
      createdAt,
      updatedAt: createdAt,
    },
    latestTurn: {
      turnId,
      state: "running",
      requestedAt: createdAt,
      startedAt: createdAt,
      completedAt: null,
      assistantMessageId: null,
    },
    hasPendingApprovals: kind === "approval",
    hasPendingUserInput: kind === "question",
    activities: [
      kind === "question"
        ? makeActivity({
            id: "peer-question-requested",
            kind: "user-input.requested",
            tone: "info",
            createdAt,
            sequence: 1,
            turnId,
            payload: {
              requestId: questionId,
              lifecycleGeneration: "generation-7",
              questions: [
                {
                  id: "approach",
                  header: "Approach",
                  question: "Which approach?",
                  options: [
                    { label: "Rewrite", description: "Start over" },
                    { label: "Patch", description: "Smallest change" },
                  ],
                },
              ],
            },
          })
        : makeActivity({
            id: "peer-approval-requested",
            kind: "approval.requested",
            tone: "approval",
            createdAt,
            sequence: 1,
            turnId,
            payload: {
              requestId: approvalId,
              lifecycleGeneration: "generation-3",
              requestKind: "command",
              requestType: "command_execution_approval",
              detail: "Command: git status",
            },
          }),
    ],
  });
}

function renderPeerInteractions(thread: Thread) {
  return renderHook(() =>
    useChatPendingInteractions({
      environmentApi: peerApi,
      setThreadError: () => undefined,
      threadId,
      activeThread: thread,
      runtimeMode: "approval-required",
      promptRef: { current: "" },
      setPrompt: () => undefined,
      setComposerCursor: () => undefined,
      setComposerTrigger: () => undefined,
      setComposerHighlightedItemId: () => undefined,
    }),
  );
}

function dispatchedCommands() {
  return request.mock.calls.map(([method, params]) => {
    expect(method).toBe(ORCHESTRATION_WS_METHODS.dispatchCommand);
    return (params as { command: Record<string, unknown> }).command;
  });
}

// Regression: a custom answer typed in a peer chat's composer went out as thread.turn.start.
it("answers the owner's question with the composer text through the peer relay", async () => {
  const { result } = await renderPeerInteractions(peerThread("question"));
  let accepted = false;
  await act(async () => {
    accepted = result.current.onSubmitActivePendingUserInputText("Patch only the parser");
  });
  expect(accepted).toBe(true);
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(dispatchedCommands()).toEqual([
    expect.objectContaining({
      type: "thread.user-input.respond",
      threadId,
      requestId: questionId,
      lifecycleGeneration: "generation-7",
      answers: { approach: "Patch only the parser" },
    }),
  ]);
  await vi.waitFor(() =>
    expect(retryPeerThreadDetailSync).toHaveBeenCalledWith(environmentId, threadId),
  );
});

it("answers with the chosen option when Send has no text", async () => {
  const { result } = await renderPeerInteractions(peerThread("question"));
  await act(async () => {
    result.current.onToggleActivePendingUserInputOption("approach", "Rewrite");
  });
  await act(async () => {
    expect(result.current.onSubmitActivePendingUserInputText("")).toBe(true);
  });
  await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
  expect(dispatchedCommands()).toEqual([
    expect.objectContaining({
      type: "thread.user-input.respond",
      requestId: questionId,
      lifecycleGeneration: "generation-7",
      answers: { approach: "Rewrite" },
    }),
  ]);
});

it("approves the owner's tool call through the peer relay with its generation", async () => {
  const { result } = await renderPeerInteractions(peerThread("approval"));
  expect(result.current.activePendingApproval?.requestId).toBe(approvalId);
  await act(async () => {
    await result.current.onRespondToApproval(approvalId, "accept", "generation-3", "command");
  });
  expect(dispatchedCommands()).toEqual([
    expect.objectContaining({
      type: "thread.approval.respond",
      requestId: approvalId,
      decision: "accept",
      lifecycleGeneration: "generation-3",
    }),
  ]);
});
