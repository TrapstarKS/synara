/**
 * GitLabCli - Effect service contract for `glab` process interactions.
 *
 * Mirrors the subset of {@link GitHubCli} the PR panel needs, mapped into the same shapes, so
 * GitLab merge requests render through the existing pull request UI.
 *
 * @module GitLabCli
 */
import { ServiceMap } from "effect";
import type { Effect } from "effect";
import type {
  GitPullRequestCheck,
  GitPullRequestComment,
  PullRequestAction,
  PullRequestDetail,
  PullRequestMergeMethod,
} from "@synara/contracts";
import type { GitLabRepository } from "@synara/shared/gitlabRepository";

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
      readonly action: PullRequestAction;
      readonly mergeMethod?: PullRequestMergeMethod;
    },
  ) => Effect.Effect<{ readonly mergeOutcome: "merged" | null }, GitLabCliError>;

  readonly commentOnMergeRequest: (
    input: GitLabMergeRequestInput & { readonly body: string },
  ) => Effect.Effect<void, GitLabCliError>;
}

export class GitLabCli extends ServiceMap.Service<GitLabCli, GitLabCliShape>()(
  "synara/git/Services/GitLabCli",
) {}
