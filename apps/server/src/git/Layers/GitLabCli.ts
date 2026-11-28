import { Effect, Layer } from "effect";
import { gitLabRepositoryKey, type GitLabRepository } from "@synara/shared/gitlabRepository";

import { runProcess } from "../../processRunner";
import { GitLabCliError } from "../Errors.ts";
import {
  gitLabPipelineCheck,
  mapGitLabCommits,
  mapGitLabDiscussions,
  mapGitLabMergeCapabilities,
  mapGitLabMergeRequest,
  mapGitLabMergeRequestDetail,
  mapGitLabMergeRequestList,
  mapGitLabPipelineJobs,
  parseGitLabJson,
  toGitPullRequestCheck,
  type GitLabMergeRequest,
} from "../gitLabMergeRequestJson.ts";
import {
  GitLabCli,
  type GitLabCliShape,
  type GitLabMergeRequestInput,
} from "../Services/GitLabCli.ts";

const DEFAULT_TIMEOUT_MS = 30_000;
const MERGE_REQUEST_DIFF_MAX_BYTES = 8 * 1024 * 1024;
const API_PAGE_SIZE = 100;

export function normalizeGitLabCliError(operation: string, error: unknown): GitLabCliError {
  if (!(error instanceof Error)) {
    return new GitLabCliError({
      operation,
      detail: "GitLab CLI command failed.",
      reason: "other",
      cause: error,
    });
  }
  if (error.message.includes("Command not found: glab")) {
    return new GitLabCliError({
      operation,
      detail: "GitLab CLI (`glab`) is required but not available on PATH.",
      reason: "not-installed",
      cause: error,
    });
  }
  const lower = error.message.toLowerCase();
  if (
    lower.includes("glab auth login") ||
    lower.includes("has not been authenticated") ||
    lower.includes("not logged in") ||
    lower.includes("401 unauthorized") ||
    lower.includes("http 401")
  ) {
    return new GitLabCliError({
      operation,
      detail: "GitLab CLI is not authenticated. Run `glab auth login` and retry.",
      reason: "not-authenticated",
      cause: error,
    });
  }
  if (lower.includes("404 not found") || lower.includes("http 404")) {
    return new GitLabCliError({
      operation,
      detail: "Merge request not found, or the signed-in GitLab account cannot see the project.",
      reason: "other",
      cause: error,
    });
  }
  return new GitLabCliError({
    operation,
    detail: `GitLab CLI command failed: ${error.message}`,
    reason: "other",
    cause: error,
  });
}

function projectApiPath(repository: GitLabRepository): string {
  return `projects/${encodeURIComponent(repository.path)}`;
}

export const makeGitLabCli = Effect.sync(() => {
  const execute = (input: {
    readonly operation: string;
    readonly cwd: string;
    readonly args: ReadonlyArray<string>;
    readonly stdin?: string;
    readonly maxBufferBytes?: number;
    readonly outputMode?: "error" | "truncate";
  }) =>
    Effect.tryPromise({
      try: (signal) =>
        runProcess("glab", input.args, {
          cwd: input.cwd,
          timeoutMs: DEFAULT_TIMEOUT_MS,
          signal,
          env: { ...process.env, NO_COLOR: "1", GLAB_CHECK_UPDATE: "false" },
          ...(input.stdin !== undefined ? { stdin: input.stdin } : {}),
          ...(input.maxBufferBytes !== undefined ? { maxBufferBytes: input.maxBufferBytes } : {}),
          ...(input.outputMode !== undefined ? { outputMode: input.outputMode } : {}),
        }),
      catch: (error) => normalizeGitLabCliError(input.operation, error),
    });

  const readJson = (input: Parameters<typeof execute>[0]) =>
    execute(input).pipe(Effect.map((result) => parseGitLabJson(result.stdout)));

  const api = (operation: string, cwd: string, repository: GitLabRepository, endpoint: string) =>
    readJson({ operation, cwd, args: ["api", "--hostname", repository.host, endpoint] });

  const repoArgs = (repository: GitLabRepository) => ["-R", gitLabRepositoryKey(repository)];

  const viewMergeRequest = (operation: string, input: GitLabMergeRequestInput) =>
    readJson({
      operation,
      cwd: input.cwd,
      args: ["mr", "view", String(input.number), ...repoArgs(input.repository), "--output", "json"],
    }).pipe(
      Effect.flatMap((json) => {
        const mapped = mapGitLabMergeRequest(json);
        return mapped
          ? Effect.succeed(mapped)
          : Effect.fail(
              new GitLabCliError({
                operation,
                detail: "GitLab CLI returned an unreadable merge request.",
                reason: "other",
              }),
            );
      }),
    );

  const pipelineChecks = (
    operation: string,
    input: GitLabMergeRequestInput,
    mr: GitLabMergeRequest,
  ) => {
    const pipeline = mr.headPipeline;
    if (!pipeline) return Effect.succeed([]);
    return api(
      operation,
      input.cwd,
      input.repository,
      `${projectApiPath(input.repository)}/pipelines/${pipeline.id}/jobs?per_page=${API_PAGE_SIZE}`,
    ).pipe(
      Effect.map(mapGitLabPipelineJobs),
      Effect.map((checks) => (checks.length > 0 ? checks : [gitLabPipelineCheck(pipeline)])),
      Effect.catch(() => Effect.succeed([gitLabPipelineCheck(pipeline)])),
    );
  };

  const discussions = (operation: string, input: GitLabMergeRequestInput, url: string) =>
    api(
      operation,
      input.cwd,
      input.repository,
      `${projectApiPath(input.repository)}/merge_requests/${input.number}/discussions?per_page=${API_PAGE_SIZE}`,
    ).pipe(
      Effect.map((json) => ({
        ...mapGitLabDiscussions(json, url),
        truncated: Array.isArray(json) && json.length >= API_PAGE_SIZE,
      })),
    );

  const service: GitLabCliShape = {
    listMergeRequests: (input) =>
      readJson({
        operation: "listMergeRequests",
        cwd: input.cwd,
        args: [
          "mr",
          "list",
          ...repoArgs(input.repository),
          "--source-branch",
          input.sourceBranch,
          "--all",
          "--per-page",
          String(input.limit ?? 20),
          "--output",
          "json",
        ],
      }).pipe(Effect.map((json) => mapGitLabMergeRequestList(json).map((mr) => mr.summary))),

    getMergeRequest: (input) =>
      viewMergeRequest("getMergeRequest", input).pipe(Effect.map((mr) => mr.summary)),

    getMergeRequestSnapshot: (input) =>
      Effect.gen(function* () {
        const mr = yield* viewMergeRequest("getMergeRequestSnapshot", input);
        const [checks, comments] = yield* Effect.all(
          [
            pipelineChecks("getMergeRequestSnapshot", input, mr),
            discussions("getMergeRequestSnapshot", input, mr.summary.url).pipe(
              Effect.map((result) => ({ comments: result.unresolved, commentsError: null })),
              Effect.catch((error) =>
                Effect.succeed({ comments: [], commentsError: error.detail }),
              ),
            ),
          ],
          { concurrency: 2 },
        );
        return { summary: mr.summary, checks: checks.map(toGitPullRequestCheck), ...comments };
      }),

    getMergeRequestDetail: (input) =>
      Effect.gen(function* () {
        const operation = "getMergeRequestDetail";
        const projectPath = projectApiPath(input.repository);
        const [mr, commits, mergeCapabilities] = yield* Effect.all(
          [
            viewMergeRequest(operation, input),
            api(
              operation,
              input.cwd,
              input.repository,
              `${projectPath}/merge_requests/${input.number}/commits?per_page=${API_PAGE_SIZE}`,
            ).pipe(
              Effect.map(mapGitLabCommits),
              Effect.catch(() => Effect.succeed([])),
            ),
            api(operation, input.cwd, input.repository, projectPath).pipe(
              Effect.map(mapGitLabMergeCapabilities),
              Effect.catch(() => Effect.succeed(mapGitLabMergeCapabilities(null))),
            ),
          ],
          { concurrency: 3 },
        );
        const [checks, commentResult] = yield* Effect.all(
          [
            pipelineChecks(operation, input, mr),
            discussions(operation, input, mr.summary.url).pipe(
              Effect.map((result) => ({ ...result, incomplete: false })),
              Effect.catch(() =>
                Effect.succeed({
                  comments: [],
                  unresolved: [],
                  truncated: false,
                  incomplete: true,
                }),
              ),
            ),
          ],
          { concurrency: 2 },
        );
        return {
          ...mapGitLabMergeRequestDetail(mr),
          checks,
          comments: commentResult.comments.toSorted((left, right) =>
            left.createdAt.localeCompare(right.createdAt),
          ),
          commentsTruncated: commentResult.truncated,
          commentsIncomplete: commentResult.incomplete,
          commits,
          mergeCapabilities,
          stack: null,
          stackMetadataIncomplete: false,
          provider: "gitlab" as const,
        };
      }),

    getMergeRequestDiff: (input) =>
      execute({
        operation: "getMergeRequestDiff",
        cwd: input.cwd,
        args: ["mr", "diff", String(input.number), ...repoArgs(input.repository), "--raw"],
        maxBufferBytes: MERGE_REQUEST_DIFF_MAX_BYTES,
        outputMode: "truncate",
      }).pipe(
        Effect.map((result) => ({
          patch: result.stdout,
          truncated: result.stdoutTruncated === true,
        })),
      ),

    runMergeRequestAction: (input) => {
      const reference = [String(input.number), ...repoArgs(input.repository)];
      let args: string[];
      switch (input.action) {
        case "merge":
          // `glab mr merge` defaults to auto-merge; the panel's Merge means "merge now".
          args = [
            "mr",
            "merge",
            ...reference,
            "--yes",
            "--auto-merge=false",
            ...(input.mergeMethod === "squash" ? ["--squash"] : []),
            ...(input.mergeMethod === "rebase" ? ["--rebase"] : []),
          ];
          break;
        case "ready":
          args = ["mr", "update", ...reference, "--ready"];
          break;
        case "draft":
          args = ["mr", "update", ...reference, "--draft"];
          break;
        case "close":
          args = ["mr", "close", ...reference];
          break;
        case "reopen":
          args = ["mr", "reopen", ...reference];
          break;
      }
      return execute({ operation: "runMergeRequestAction", cwd: input.cwd, args }).pipe(
        Effect.as({ mergeOutcome: input.action === "merge" ? ("merged" as const) : null }),
      );
    },

    commentOnMergeRequest: (input) =>
      // The body travels over stdin: argv is visible in process listings and is echoed back
      // inside process-runner failure messages, so it must never carry user-authored content.
      execute({
        operation: "commentOnMergeRequest",
        cwd: input.cwd,
        args: [
          "api",
          "--hostname",
          input.repository.host,
          "--method",
          "POST",
          `${projectApiPath(input.repository)}/merge_requests/${input.number}/notes`,
          "--input",
          "-",
        ],
        stdin: JSON.stringify({ body: input.body }),
      }).pipe(Effect.asVoid),
  };
  return service;
});

export const GitLabCliLive = Layer.effect(GitLabCli, makeGitLabCli);
