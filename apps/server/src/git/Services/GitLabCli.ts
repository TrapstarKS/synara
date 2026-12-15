/**
 * GitLabCli - Effect service contract for `glab` process interactions.
 *
 * Merge requests mirror the subset of {@link GitHubCli} the PR panel needs, mapped into the same
 * shapes, so GitLab merge requests render through the existing pull request UI. Issues are
 * read-only and feed the inbox.
 *
 * @module GitLabCli
 */
import { ServiceMap } from "effect";
import type { Effect } from "effect";
import type {
  GitHubInboxSort,
  GitHubInboxState,
  GitPullRequestCheck,
  GitPullRequestComment,
  PullRequestAction,
  PullRequestActor,
  PullRequestDetail,
  PullRequestLabel,
  PullRequestMergeMethod,
} from "@synara/contracts";
import type { GitLabProjectRef, GitLabRepository } from "@synara/shared/gitlabRepository";

import type { GitLabCliError } from "../Errors.ts";
import type { GitHubPullRequestSummary } from "./GitHubCli.ts";

export interface GitLabMergeRequestInput {
  readonly cwd: string;
  readonly repository: GitLabRepository;
  readonly number: number;
}

/** Everything the detail panel needs except the project-local fields the service adds. */
export type GitLabMergeRequestDetailData = Omit<
  PullRequestDetail,
  "projectId" | "projectTitle" | "workspaceRoot" | "repository"
>;

/** One GitLab issue as `glab` reports it, normalized to the inbox's issue fields. */
export interface GitLabIssueData {
  /** The project-scoped `iid`, which GitLab shows as `#12`. */
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly author: PullRequestActor | null;
  readonly state: "open" | "closed";
  readonly labels: ReadonlyArray<PullRequestLabel>;
  readonly assignees: ReadonlyArray<PullRequestActor>;
  readonly commentCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly closedAt: string | null;
  readonly body: string;
}

export interface GitLabIssueList {
  readonly issues: ReadonlyArray<GitLabIssueData>;
  /** The project has more issues in this state than one page returned. */
  readonly truncated: boolean;
}

/**
 * GitLab access through `glab`, so Synara stores no GitLab tokens. Issue commands name their
 * host, so GitLab.com and self-hosted instances use whatever `glab auth login` configured.
 */
export interface GitLabCliShape {
  /** Merge requests in any state whose source branch is `sourceBranch`. */
  readonly listMergeRequests: (input: {
    readonly cwd: string;
    readonly repository: GitLabRepository;
    readonly sourceBranch: string;
    readonly limit?: number;
  }) => Effect.Effect<ReadonlyArray<GitHubPullRequestSummary>, GitLabCliError>;

  readonly getMergeRequest: (
    input: GitLabMergeRequestInput,
  ) => Effect.Effect<GitHubPullRequestSummary, GitLabCliError>;

  /** Summary, pipeline jobs as checks, and unresolved discussion roots for the status panel. */
  readonly getMergeRequestSnapshot: (input: GitLabMergeRequestInput) => Effect.Effect<
    {
      readonly summary: GitHubPullRequestSummary;
      readonly checks: ReadonlyArray<GitPullRequestCheck>;
      readonly comments: ReadonlyArray<GitPullRequestComment>;
      readonly commentsError: string | null;
    },
    GitLabCliError
  >;

  readonly getMergeRequestDetail: (
    input: GitLabMergeRequestInput,
  ) => Effect.Effect<GitLabMergeRequestDetailData, GitLabCliError>;

  readonly getMergeRequestDiff: (
    input: GitLabMergeRequestInput,
  ) => Effect.Effect<{ readonly patch: string; readonly truncated: boolean }, GitLabCliError>;

  readonly runMergeRequestAction: (
    input: GitLabMergeRequestInput & {
      readonly action: Exclude<PullRequestAction, "approve">;
      readonly mergeMethod?: PullRequestMergeMethod;
    },
  ) => Effect.Effect<{ readonly mergeOutcome: "merged" | null }, GitLabCliError>;

  readonly commentOnMergeRequest: (
    input: GitLabMergeRequestInput & { readonly body: string },
  ) => Effect.Effect<void, GitLabCliError>;

  readonly listIssues: (input: {
    readonly project: GitLabProjectRef;
    readonly state: GitHubInboxState;
    readonly sort: GitHubInboxSort;
  }) => Effect.Effect<GitLabIssueList, GitLabCliError>;
  readonly getIssue: (input: {
    readonly project: GitLabProjectRef;
    readonly number: number;
  }) => Effect.Effect<GitLabIssueData, GitLabCliError>;
  /** True when `glab` is signed in to the host, which marks a self-hosted host without
   * "gitlab" in its name as GitLab. Never fails: a missing `glab` is simply false. */
  readonly isAuthenticatedHost: (input: { readonly host: string }) => Effect.Effect<boolean>;
}

export class GitLabCli extends ServiceMap.Service<GitLabCli, GitLabCliShape>()(
  "synara/git/Services/GitLabCli",
) {}
