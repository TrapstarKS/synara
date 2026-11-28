import type { PullRequestComment } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import type { PullRequestWatchCursor } from "../persistence/Services/PullRequestAutoFixRepository.ts";
import {
  buildPullRequestWatchEndedPrompt,
  buildPullRequestWatchNewsText,
  evaluatePullRequestWatch,
  PULL_REQUEST_WATCH_COMMENT_WAKE_LIMIT,
} from "./pullRequestWatchNews.ts";

const now = "2026-10-03T12:00:00.000Z";
const remark = (
  id: string,
  login: string,
  createdAt: string,
  options: { reviewState?: string; body?: string } = {},
): PullRequestComment => ({
  id,
  kind: options.reviewState ? "review" : "issue-comment",
  author: { login, avatarUrl: null, name: null, url: null },
  body: options.body ?? "Please change this",
  createdAt,
  updatedAt: null,
  url: null,
  path: null,
  reviewState: options.reviewState ?? null,
});
const cursor = (overrides: Partial<PullRequestWatchCursor> = {}): PullRequestWatchCursor => ({
  remarksThrough: "2026-10-03T10:00:00.000Z",
  remarkIds: ["seen"],
  conflicting: false,
  headSha: "a",
  commentWakes: 0,
  ...overrides,
});
const evaluate = (input: Partial<Parameters<typeof evaluatePullRequestWatch>[0]>) =>
  evaluatePullRequestWatch({
    cursor: cursor(),
    remarks: [],
    ownLogin: "me",
    mergeability: "mergeable",
    headSha: "a",
    now,
    ...input,
  });

describe("evaluatePullRequestWatch", () => {
  it("records a baseline on the first read without waking", () => {
    const result = evaluate({
      cursor: null,
      remarks: [remark("x", "reviewer", "2026-10-03T09:00:00Z")],
      mergeability: "conflicting",
    });
    expect(result.news).toBeNull();
    expect(result.next).toEqual({
      remarksThrough: "2026-10-03T09:00:00.000Z",
      remarkIds: ["x"],
      conflicting: true,
      headSha: "a",
      commentWakes: 0,
    });
    expect(evaluate({ cursor: null }).next.remarksThrough).toBe(now);
  });

  it("wakes once per remark, telling same-second remarks apart by id", () => {
    const remarks = [
      remark("seen", "reviewer", "2026-10-03T10:00:00Z"),
      remark("same-second", "reviewer", "2026-10-03T10:00:00Z"),
    ];
    const first = evaluate({ remarks });
    expect(first.news?.remarks).toEqual([
      { kind: "issue-comment", authorLogin: "reviewer", reviewState: null },
    ]);
    expect(first.next.remarkIds).toEqual(["seen", "same-second"]);
    expect(evaluate({ cursor: first.next, remarks }).news).toBeNull();
  });

  it("ignores own remarks, noisy bot comments, drafts, dismissals and bare approvals", () => {
    const at = "2026-10-03T11:00:00Z";
    const result = evaluate({
      remarks: [
        remark("own", "ME", at),
        remark("bot", "vercel[bot]", at),
        remark("ci", "github-actions", at),
        remark("draft", "reviewer", at, { reviewState: "PENDING" }),
        remark("dismissed", "reviewer", at, { reviewState: "DISMISSED" }),
        remark("approved", "reviewer", at, { reviewState: "APPROVED", body: " " }),
      ],
    });
    expect(result.news).toBeNull();
    // The cursor still moves past them so they are never re-read.
    expect(result.next.remarksThrough).toBe("2026-10-03T11:00:00.000Z");
    // Bot reviews and approvals with a body still count.
    expect(
      evaluate({
        remarks: [
          remark("bot-review", "coderabbitai[bot]", at, { reviewState: "COMMENTED" }),
          remark("lgtm", "reviewer", at, { reviewState: "APPROVED", body: "LGTM, one nit" }),
        ],
      }).news?.remarks,
    ).toHaveLength(2);
  });

  it("tells a conflict once per head, keeping it through an unknown mergeability", () => {
    const appeared = evaluate({ mergeability: "conflicting" });
    expect(appeared.news).toEqual({ remarks: [], conflicting: true });
    expect(evaluate({ cursor: appeared.next, mergeability: "conflicting" }).news).toBeNull();
    const computing = evaluate({ cursor: appeared.next, mergeability: "unknown" });
    expect(computing.next.conflicting).toBe(true);
    expect(evaluate({ cursor: computing.next, mergeability: "conflicting" }).news).toBeNull();
    // A push that leaves the conflict in place is news again.
    expect(
      evaluate({ cursor: appeared.next, mergeability: "conflicting", headSha: "b" }).news,
    ).toEqual({ remarks: [], conflicting: true });
    expect(evaluate({ cursor: appeared.next }).next.conflicting).toBe(false);
  });

  it("stops comment-only wakes at the limit until a push", () => {
    const late = (id: string, minute = "00") => [
      remark(id, "reviewer", `2026-10-03T11:${minute}:00Z`),
    ];
    const last = evaluate({
      cursor: cursor({ commentWakes: PULL_REQUEST_WATCH_COMMENT_WAKE_LIMIT - 1 }),
      remarks: late("tenth"),
    });
    expect(last.news).not.toBeNull();
    expect(last.lastCommentWake).toBe(true);
    const muted = evaluate({ cursor: last.next, remarks: late("eleventh", "01") });
    expect(muted.news).toBeNull();
    expect(muted.next.remarkIds).toEqual(["eleventh"]);
    const pushed = evaluate({ cursor: last.next, remarks: late("after-push", "02"), headSha: "b" });
    expect(pushed.news).not.toBeNull();
    expect(pushed.next.commentWakes).toBe(1);
  });
});

describe("PR watch messages", () => {
  it("names counts and safe logins without quoting remark text", () => {
    const text = buildPullRequestWatchNewsText({
      news: {
        remarks: [
          { kind: "review", authorLogin: "alice", reviewState: "CHANGES_REQUESTED" },
          { kind: "issue-comment", authorLogin: "bob", reviewState: null },
          { kind: "issue-comment", authorLogin: "evil`; rm -rf", reviewState: null },
        ],
        conflicting: true,
      },
      prNumber: 7,
      pullRequestUrl: "https://github.com/o/r/pull/7",
      baseBranch: "main",
      headBranch: "feature/a",
      lastCommentWake: false,
    });
    expect(text).toContain("1 review requesting changes, 2 comments from @alice, @bob.");
    expect(text).toContain("gh api repos/o/r/pulls/7/comments");
    expect(text).toContain("merge conflicts with `main`. Update `feature/a`");
    expect(text).not.toContain("evil");
  });

  it("tells a merged or closed PR as a notice only", () => {
    expect(
      buildPullRequestWatchEndedPrompt({ prNumber: 7, state: "merged", baseBranch: "main" }),
    ).toBe(
      "PR watch: PR #7 was merged into `main`, so Auto-fix CI stopped watching it. This is only a notice: reply briefly and don't start new work.",
    );
    expect(
      buildPullRequestWatchEndedPrompt({ prNumber: 7, state: "closed", baseBranch: null }),
    ).toContain("If it is reopened, turn Auto-fix CI on again");
  });
});
