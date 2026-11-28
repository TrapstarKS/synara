import { describe, expect, it } from "vitest";

import { normalizeGitLabCliError } from "./Layers/GitLabCli.ts";
import {
  mapGitLabCiStatus,
  mapGitLabCommits,
  mapGitLabDiscussions,
  mapGitLabMergeCapabilities,
  mapGitLabMergeRequest,
  mapGitLabMergeRequestDetail,
  mapGitLabMergeRequestList,
  mapGitLabPipelineJobs,
  parseGitLabJson,
} from "./gitLabMergeRequestJson.ts";

// Hand-written fixtures shaped like `glab mr view --output json` / GitLab REST v4 responses.
const MR_URL = "https://gitlab.example.org/team/widgets/-/merge_requests/7";
const mergeRequestFixture = {
  id: 9001,
  iid: 7,
  project_id: 55,
  source_project_id: 55,
  target_project_id: 55,
  title: "Add widget sorting",
  description: "Sorts widgets by name.",
  state: "opened",
  draft: false,
  work_in_progress: false,
  source_branch: "feature/sort",
  target_branch: "main",
  web_url: MR_URL,
  has_conflicts: false,
  detailed_merge_status: "mergeable",
  merge_status: "can_be_merged",
  changes_count: "3",
  created_at: "2026-01-01T10:00:00.000Z",
  updated_at: "2026-01-02T10:00:00.000Z",
  merged_at: null,
  closed_at: null,
  author: {
    username: "sample-dev",
    name: "Sample Dev",
    avatar_url: "https://gitlab.example.org/avatar.png",
    web_url: "https://gitlab.example.org/sample-dev",
  },
  reviewers: [{ username: "sample-reviewer", name: "Sample Reviewer" }],
  labels: ["backend", ""],
  head_pipeline: {
    id: 321,
    status: "running",
    web_url: "https://gitlab.example.org/team/widgets/-/pipelines/321",
  },
};

describe("mapGitLabMergeRequest", () => {
  it("maps glab merge request JSON into the shared pull request summary", () => {
    const mapped = mapGitLabMergeRequest(parseGitLabJson(JSON.stringify(mergeRequestFixture)));
    expect(mapped?.summary).toEqual({
      number: 7,
      title: "Add widget sorting",
      url: MR_URL,
      baseRefName: "main",
      headRefName: "feature/sort",
      state: "open",
      isDraft: false,
      mergeability: "mergeable",
      additions: null,
      deletions: null,
      changedFiles: 3,
      isCrossRepository: false,
      updatedAt: "2026-01-02T10:00:00.000Z",
    });
    expect(mapped?.headPipeline).toEqual({
      id: 321,
      status: "running",
      url: "https://gitlab.example.org/team/widgets/-/pipelines/321",
    });
  });

  it.each([
    [{ state: "merged" }, "merged"],
    [{ state: "closed" }, "closed"],
    [{ state: "locked" }, "closed"],
  ] as const)("maps state %o", (patch, expected) => {
    expect(mapGitLabMergeRequest({ ...mergeRequestFixture, ...patch })?.summary.state).toBe(
      expected,
    );
  });

  it("maps drafts, conflicts, unsettled merge status and saturated change counts", () => {
    const conflicted = mapGitLabMergeRequest({
      ...mergeRequestFixture,
      draft: true,
      has_conflicts: true,
      changes_count: "1000+",
    });
    expect(conflicted?.summary).toMatchObject({
      isDraft: true,
      mergeability: "conflicting",
      changedFiles: null,
    });
    expect(
      mapGitLabMergeRequest({ ...mergeRequestFixture, detailed_merge_status: "checking" })?.summary
        .mergeability,
    ).toBe("unknown");
    expect(
      mapGitLabMergeRequest({ ...mergeRequestFixture, source_project_id: 99 })?.summary
        .isCrossRepository,
    ).toBe(true);
  });

  it("drops malformed entries from list output", () => {
    const { iid: _iid, ...missingIid } = mergeRequestFixture;
    expect(mapGitLabMergeRequestList([mergeRequestFixture, missingIid, null, "x"])).toHaveLength(1);
    expect(mapGitLabMergeRequestList(parseGitLabJson("not json"))).toEqual([]);
    expect(mapGitLabMergeRequestList(parseGitLabJson("[]"))).toEqual([]);
  });

  it("maps detail fields", () => {
    const mapped = mapGitLabMergeRequest(mergeRequestFixture);
    expect(mapped && mapGitLabMergeRequestDetail(mapped)).toMatchObject({
      body: "Sorts widgets by name.",
      author: { login: "sample-dev", name: "Sample Dev" },
      reviewers: [
        { login: "sample-reviewer", name: "Sample Reviewer", avatarUrl: null, url: null },
      ],
      labels: [{ name: "backend", color: null }],
      mergeable: "mergeable",
      changedFiles: 3,
      createdAt: "2026-01-01T10:00:00.000Z",
      mergedAt: null,
    });
  });
});

describe("pipeline checks", () => {
  it.each([
    ["success", false, "success"],
    ["failed", false, "failure"],
    ["failed", true, "neutral"],
    ["canceled", false, "cancelled"],
    ["skipped", false, "skipped"],
    ["manual", false, "neutral"],
    ["running", false, "pending"],
    ["waiting_for_resource", false, "pending"],
    [null, false, "pending"],
  ] as const)("maps %s (allow_failure=%s) to %s", (status, allowFailure, expected) => {
    expect(mapGitLabCiStatus(status, allowFailure)).toBe(expected);
  });

  it("maps pipeline jobs", () => {
    expect(
      mapGitLabPipelineJobs([
        {
          name: "unit",
          stage: "test",
          status: "failed",
          allow_failure: false,
          web_url: "https://gitlab.example.org/team/widgets/-/jobs/1",
          started_at: "2026-01-02T10:01:00.000Z",
          finished_at: "2026-01-02T10:02:00.000Z",
        },
        { stage: "build", status: "success" },
      ]),
    ).toEqual([
      {
        name: "unit",
        status: "failure",
        description: "test",
        url: "https://gitlab.example.org/team/widgets/-/jobs/1",
        startedAt: "2026-01-02T10:01:00.000Z",
        completedAt: "2026-01-02T10:02:00.000Z",
      },
    ]);
  });
});

describe("mapGitLabDiscussions", () => {
  it("keeps user notes, skips system notes, and reports unresolved thread roots", () => {
    const result = mapGitLabDiscussions(
      [
        {
          individual_note: true,
          notes: [
            {
              id: 11,
              type: null,
              system: false,
              body: "Looks good overall.",
              created_at: "2026-01-02T11:00:00.000Z",
              author: { username: "sample-reviewer" },
            },
          ],
        },
        {
          individual_note: false,
          notes: [
            {
              id: 12,
              type: "DiffNote",
              system: false,
              resolvable: true,
              resolved: false,
              body: "Handle the empty list.",
              created_at: "2026-01-02T12:00:00.000Z",
              author: { username: "sample-reviewer" },
              position: { new_path: "src/sort.ts" },
            },
            {
              id: 13,
              type: "DiffNote",
              system: false,
              resolvable: true,
              resolved: false,
              body: "Done.",
              created_at: "2026-01-02T13:00:00.000Z",
              author: { username: "sample-dev" },
              position: { new_path: "src/sort.ts" },
            },
          ],
        },
        {
          notes: [
            {
              id: 14,
              type: "DiffNote",
              system: false,
              resolvable: true,
              resolved: true,
              body: "Resolved nit.",
              created_at: "2026-01-02T14:00:00.000Z",
              author: { username: "sample-reviewer" },
            },
          ],
        },
        {
          notes: [
            {
              id: 15,
              system: true,
              body: "added 1 commit",
              created_at: "2026-01-02T15:00:00.000Z",
            },
          ],
        },
      ],
      MR_URL,
    );
    expect(result.comments.map((comment) => [comment.id, comment.kind])).toEqual([
      ["11", "issue-comment"],
      ["12", "review-comment"],
      ["13", "review-comment"],
      ["14", "review-comment"],
    ]);
    expect(result.unresolved).toEqual([
      {
        id: "12",
        author: "sample-reviewer",
        body: "Handle the empty list.",
        path: "src/sort.ts",
        url: `${MR_URL}#note_12`,
        createdAt: "2026-01-02T12:00:00.000Z",
      },
    ]);
  });
});

describe("commits and merge capabilities", () => {
  it("maps commits", () => {
    expect(
      mapGitLabCommits([
        {
          id: "abc123",
          title: "Sort widgets",
          message: "Sort widgets\n\nBy name.",
          committed_date: "2026-01-02T09:00:00.000Z",
          author_name: "Sample Dev",
        },
        { title: "missing id" },
      ]),
    ).toEqual([
      {
        oid: "abc123",
        messageHeadline: "Sort widgets",
        messageBody: "By name.",
        committedDate: "2026-01-02T09:00:00.000Z",
        authors: [{ login: null, name: "Sample Dev", avatarUrl: null, url: null }],
      },
    ]);
  });

  it("maps project merge settings", () => {
    expect(
      mapGitLabMergeCapabilities({
        squash_option: "never",
        remove_source_branch_after_merge: true,
      }),
    ).toEqual({ merge: true, squash: false, rebase: false, deleteBranchOnMerge: true });
    expect(mapGitLabMergeCapabilities(null)).toEqual({
      merge: true,
      squash: true,
      rebase: false,
      deleteBranchOnMerge: false,
    });
  });
});

describe("normalizeGitLabCliError", () => {
  it.each([
    ["Command not found: glab", "not-installed"],
    [
      "glab mr view 1 failed (code=1, signal=null). X gitlab.example.org has not been authenticated with glab; run `glab auth login --hostname gitlab.example.org`",
      "not-authenticated",
    ],
    [
      "glab api projects/x failed (code=1, signal=null). glab: 401 Unauthorized (HTTP 401)",
      "not-authenticated",
    ],
    ["glab mr view 9 failed (code=1, signal=null). 404 Not Found.", "other"],
  ] as const)("classifies %s", (message, reason) => {
    expect(normalizeGitLabCliError("test", new Error(message)).reason).toBe(reason);
  });
});
