import { describe, expect, it } from "vitest";

import {
  FAST_DECODE_FALLBACK,
  tryDecodeProjectionThreadRowFast,
  tryDecodeProjectionThreadShellRowFast,
} from "./projectionRowDecoders.ts";

const baseRow = {
  threadId: "thread-1",
  projectId: "project-1",
  title: "Thread",
  modelSelection: '{"provider":"codex","model":"gpt-5"}',
  runtimeMode: "full-access",
  interactionMode: "default",
  envMode: "local",
  branch: null,
  worktreePath: null,
  workingDirectory: null,
  associatedWorktreePath: null,
  associatedWorktreeBranch: null,
  associatedWorktreeRef: null,
  createBranchFlowCompleted: 0,
  isPinned: 0,
  isProjectImport: 0,
  parentThreadId: null,
  creationSource: null,
  sourceThreadId: null,
  sourceTurnId: null,
  gatewayOperationId: null,
  gatewayOperationIndex: null,
  subagentAgentId: null,
  subagentNickname: null,
  subagentRole: null,
  forkSourceThreadId: null,
  forkSourceMessageId: null,
  sidechatSourceThreadId: null,
  sidechatContext: null,
  sidechatLastActivityAt: null,
  sidechatExpiredAt: null,
  lastKnownPr: null,
  pullRequests: null,
  latestTurnId: null,
  handoff: null,
  claudeCacheReview: null,
  goal: "Ship it",
  goalStartedAt: null,
  goalPausedAt: null,
  goalBlockCount: 2,
  goalBlockLastTurnId: "turn-2",
  latestUserMessageAt: null,
  latestHumanMessageAt: null,
  pendingApprovalCount: 0,
  pendingUserInputCount: 0,
  hasPendingAsyncUserInput: 1,
  hasActionableProposedPlan: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  archivedAt: null,
  settledAt: null,
  autoArchiveDisabledAt: "2026-12-02T00:00:00.000Z",
  orchestraWorker: null,
  orchestraRole: "worker",
  trapFastMode: 1,
  usageLimitRecoverySource: null,
  usageLimitRecovery: null,
  usageLimitRecoveryCancelledAt: null,
  usageLimitRecoveryCancelledTurnId: null,
  usageLimitRecoveryLastResetAt: null,
  snoozedUntil: null,
  snoozeReminderAt: null,
  deletedAt: null,
  notes: null,
  pinnedMessages: null,
  goalAchievements: null,
};

describe("projection thread row fast decoders", () => {
  it("keeps the fork-only thread columns on the fast path", () => {
    for (const decode of [
      tryDecodeProjectionThreadShellRowFast,
      tryDecodeProjectionThreadRowFast,
    ]) {
      expect(decode(baseRow)).toMatchObject({
        goalBlockCount: 2,
        goalBlockLastTurnId: "turn-2",
        hasPendingAsyncUserInput: 1,
        autoArchiveDisabledAt: "2026-12-02T00:00:00.000Z",
        orchestraWorker: null,
        orchestraRole: "worker",
        trapFastMode: 1,
      });
    }
  });

  it("reads an unknown Orchestra role as none and leaves worker JSON to the full schema", () => {
    expect(
      tryDecodeProjectionThreadShellRowFast({ ...baseRow, orchestraRole: "conductor" }),
    ).toMatchObject({ orchestraRole: null });
    expect(
      tryDecodeProjectionThreadShellRowFast({
        ...baseRow,
        orchestraWorker: '{"provider":"codex","model":"gpt-5"}',
      }),
    ).toBe(FAST_DECODE_FALLBACK);
  });
});
