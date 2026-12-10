// Runs glab for merge requests (the fork's PR panel) and read-only repository issues
// (the inbox), using the user's saved glab authentication.
import { delimiter, dirname } from "node:path";
import type { PullRequestActor, PullRequestLabel } from "@synara/contracts";
import {
  gitLabRepositoryKey,
  gitlabProjectWebUrl,
  type GitLabProjectRef,
  type GitLabRepository,
} from "@synara/shared/gitlabRepository";
import { Effect, FileSystem, Layer } from "effect";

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
  type GitLabIssueData,
  type GitLabIssueList,
  type GitLabMergeRequestInput,
} from "../Services/GitLabCli.ts";

const MERGE_REQUEST_DIFF_MAX_BYTES = 8 * 1024 * 1024;
const API_PAGE_SIZE = 100;
const DEFAULT_TIMEOUT_MS = 30_000;
const AUTH_STATUS_TIMEOUT_MS = 10_000;
/** GitLab's largest page. One page is enough for a read-only browser; the UI says when more exist. */
export const GITLAB_ISSUE_LIST_LIMIT = 100;
const GITLAB_ISSUE_LIST_MAX_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_LINE_LENGTH = 300;
const GLAB_ENV_OVERRIDES = new Set([
  "API_PROTOCOL",
  "CA_CERT",
  "CI_JOB_TOKEN",
  "CLIENT_CERT",
  "CLIENT_KEY",
  "GIT_CEILING_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_DIR",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_WORK_TREE",
  "GITLAB_ACCESS_TOKEN",
  "GITLAB_API_HOST",
  "GITLAB_CI",
  "GITLAB_CLIENT_ID",
  "GITLAB_HOST",
  "GITLAB_REPO",
  "GITLAB_TOKEN",
  "GITLAB_URI",
  "GLAB_API_PROTOCOL",
  "GLAB_CA_CERT",
  "GLAB_CLIENT_CERT",
  "GLAB_CLIENT_CERT_PASSWORD",
  "GLAB_CLIENT_KEY",
  "GLAB_ENABLE_CI_AUTOLOGIN",
  "GLAB_IS_OAUTH2",
  "GLAB_NO_PROMPT",
  "GLAB_PROXY",
  "GLAB_SKIP_TLS_VERIFY",
  "GL_HOST",
  "JOB_TOKEN",
  "NO_COLOR",
  "NO_PROMPT",
  "OAUTH_TOKEN",
  "OAUTH2_EXPIRY_DATE",
  "OAUTH2_REFRESH_TOKEN",
  "REFRESH_TOKEN",
  "SKIP_TLS_VERIFY",
]);

// ── Parsing untrusted `glab` JSON ────────────────────────────────────

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isoDate(value: unknown): string | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  const time = Date.parse(text);
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}

/** Only absolute http(s) links on the project's own host are kept, so `glab` output cannot point
 * the "Open in GitLab" button anywhere else. */
function sameHostWebUrl(value: unknown, host: string): string | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (url.username || url.password) return null;
    return url.host.toLowerCase() === host || url.hostname.toLowerCase() === host
      ? url.toString()
      : null;
  } catch {
    return null;
  }
}

function httpsUrl(value: unknown): string | null {
  const text = nonEmptyString(value);
  if (!text) return null;
  try {
    const url = new URL(text);
    return url.protocol === "https:" || url.protocol === "http:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function parseActor(value: unknown, host: string): PullRequestActor | null {
  const record = asRecord(value);
  const login = nonEmptyString(record?.username);
  if (!record || !login) return null;
  return {
    login,
    name: nonEmptyString(record.name),
    avatarUrl: httpsUrl(record.avatar_url),
    url: sameHostWebUrl(record.web_url, host),
  };
}

function parseLabel(value: unknown): PullRequestLabel | null {
  const name = nonEmptyString(value) ?? nonEmptyString(asRecord(value)?.name);
  if (!name) return null;
  const color = /^#?([0-9a-f]{6})$/i.exec(nonEmptyString(asRecord(value)?.color) ?? "")?.[1];
  return { name, color: color ?? null };
}

function parseList<T>(value: unknown, parse: (item: unknown) => T | null): T[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const parsed = parse(item);
    return parsed === null ? [] : [parsed];
  });
}

/** Normalize one GitLab API issue object from `glab ... --output json`; null when unusable. */
export function parseGlabIssue(value: unknown, project: GitLabProjectRef): GitLabIssueData | null {
  const record = asRecord(value);
  if (!record) return null;
  const number = record.iid;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number <= 0) return null;
  const title = nonEmptyString(record.title);
  const createdAt = isoDate(record.created_at);
  if (!title || !createdAt) return null;
  const notes = record.user_notes_count;
  return {
    number,
    title,
    url:
      sameHostWebUrl(record.web_url, project.host) ??
      `${gitlabProjectWebUrl(project)}/-/issues/${number}`,
    author: parseActor(record.author, project.host),
    // GitLab says "opened"; "locked" issues are still open.
    state: record.state === "closed" ? "closed" : "open",
    labels: parseList(record.labels, parseLabel),
    assignees: parseList(record.assignees, (item) => parseActor(item, project.host)),
    commentCount: typeof notes === "number" && Number.isSafeInteger(notes) && notes > 0 ? notes : 0,
    createdAt,
    updatedAt: isoDate(record.updated_at) ?? createdAt,
    closedAt: isoDate(record.closed_at),
    body: typeof record.description === "string" ? record.description : "",
  };
}

function parseJson(stdout: string, operation: string, host: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch (cause) {
    throw new GitLabCliError({
      operation,
      host,
      detail: "GitLab CLI returned output Synara could not read. Update `glab` and retry.",
      reason: "other",
      cause,
    });
  }
}

export function parseGlabIssueList(stdout: string, project: GitLabProjectRef): GitLabIssueList {
  const parsed = stdout.trim().length === 0 ? [] : parseJson(stdout, "listIssues", project.host);
  if (!Array.isArray(parsed)) {
    throw new GitLabCliError({
      operation: "listIssues",
      host: project.host,
      detail: "GitLab CLI returned output Synara could not read. Update `glab` and retry.",
      reason: "other",
    });
  }
  return {
    issues: parseList(parsed, (item) => parseGlabIssue(item, project)),
    truncated: parsed.length >= GITLAB_ISSUE_LIST_LIMIT,
  };
}

// ── Errors ───────────────────────────────────────────────────────────

/** The stderr of a failed `glab` run, without the command line `runProcess` puts first. */
function failureOutput(message: string): { readonly stderr: string; readonly timedOut: boolean } {
  const exit = /(failed \(code=[^)]*\)|timed out)\.\s*([\s\S]*)$/.exec(message);
  if (!exit) return { stderr: message, timedOut: false };
  return { stderr: exit[2] ?? "", timedOut: exit[1] === "timed out" };
}

/** Short reason for the UI: the last stderr line, never the command line. */
function stderrSummary(stderr: string): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const line = (lines.at(-1) ?? "").replace(/^(?:glab:\s*)?(?:error:\s*)?/i, "");
  return line.length > MAX_ERROR_LINE_LENGTH
    ? `${line.slice(0, MAX_ERROR_LINE_LENGTH - 3)}...`
    : line;
}

function normalizeGitLabIssueCliError(
  operation: string,
  host: string,
  error: unknown,
): GitLabCliError {
  if (error instanceof GitLabCliError) return error;
  const message = error instanceof Error ? error.message : "";
  if (message.includes("Command not found: glab")) {
    return new GitLabCliError({
      operation,
      host,
      detail: "GitLab CLI (`glab`) is required to list GitLab issues. Install it, then retry.",
      reason: "not-installed",
      cause: error,
    });
  }
  // Classify on stderr only: the command line holds the project path and issue number.
  const { stderr, timedOut } = failureOutput(message);
  const lower = stderr.toLowerCase();
  if (
    lower.includes("401") ||
    lower.includes("unauthorized") ||
    lower.includes("glab auth login") ||
    lower.includes("not authenticated") ||
    lower.includes("no token") ||
    lower.includes("token is invalid") ||
    lower.includes("invalid_token")
  ) {
    return new GitLabCliError({
      operation,
      host,
      detail: `GitLab CLI is not signed in to ${host}. Run \`glab auth login --hostname ${host}\`, then retry.`,
      reason: "not-authenticated",
      cause: error,
    });
  }
  if (lower.includes("404") || lower.includes("not found")) {
    return new GitLabCliError({
      operation,
      host,
      detail: `GitLab project or issue not found on ${host}, or this account cannot see it.`,
      reason: "not-found",
      cause: error,
    });
  }
  const summary = timedOut ? "glab timed out." : stderrSummary(stderr);
  return new GitLabCliError({
    operation,
    host,
    detail: summary.length > 0 ? `GitLab CLI failed: ${summary}` : "GitLab CLI failed.",
    reason: "other",
    cause: error,
  });
}

// ── Layer ────────────────────────────────────────────────────────────

function glabProcessOptions(
  cwd: string,
  ceiling: string,
  host: string,
  signal: AbortSignal,
  timeoutMs: number,
) {
  // Keep the user's global glab configuration and keyring while excluding overrides for any host.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !GLAB_ENV_OVERRIDES.has(key.toUpperCase())),
  );
  return {
    cwd,
    timeoutMs,
    signal,
    env: {
      ...env,
      GIT_CEILING_DIRECTORIES: ceiling,
      GITLAB_HOST: host,
      GLAB_NO_PROMPT: "true",
      NO_PROMPT: "true",
      NO_COLOR: "1",
    },
  };
}

function normalizeGitLabMergeRequestCliError(operation: string, error: unknown): GitLabCliError {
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

/**
 * Maps a failed `glab` run to a short, UI-safe error. Merge request calls pass
 * `(operation, error)`; host-scoped issue calls pass `(operation, host, error)`.
 */
export function normalizeGitLabCliError(operation: string, error: unknown): GitLabCliError;
export function normalizeGitLabCliError(
  operation: string,
  host: string,
  error: unknown,
): GitLabCliError;
export function normalizeGitLabCliError(
  operation: string,
  ...rest: [unknown] | [string, unknown]
): GitLabCliError {
  return rest.length === 2
    ? normalizeGitLabIssueCliError(operation, rest[0], rest[1])
    : normalizeGitLabMergeRequestCliError(operation, rest[0]);
}

function projectApiPath(repository: GitLabRepository): string {
  return `projects/${encodeURIComponent(repository.path)}`;
}

export const makeGitLabCli = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;

  const runGlab = <A>(
    operation: string,
    host: string,
    timeoutMs: number,
    run: (options: ReturnType<typeof glabProcessOptions>) => Promise<A>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        // glab also reads repository-local settings. Keep Git discovery in a fresh directory
        // even when the system's temporary directory is inside a repository.
        const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "synara-glab-" }).pipe(
          Effect.flatMap(fileSystem.realPath),
          Effect.mapError(
            (cause) =>
              new GitLabCliError({
                operation,
                host,
                detail: "GitLab CLI could not start in an isolated directory.",
                reason: "other",
                cause,
              }),
          ),
        );
        const ceiling = dirname(cwd);
        // Git reads a delimited list and cannot represent a ceiling containing that delimiter.
        if (ceiling.includes(delimiter)) {
          return yield* new GitLabCliError({
            operation,
            host,
            detail: "GitLab CLI could not start in an isolated directory.",
            reason: "other",
          });
        }
        return yield* Effect.tryPromise({
          try: (signal) => run(glabProcessOptions(cwd, ceiling, host, signal, timeoutMs)),
          catch: (error) => normalizeGitLabCliError(operation, host, error),
        });
      }),
    );

  const listIssues: GitLabCliShape["listIssues"] = (input) =>
    runGlab("listIssues", input.project.host, DEFAULT_TIMEOUT_MS, async (options) => {
      const args = [
        "issue",
        "list",
        "--repo",
        gitlabProjectWebUrl(input.project),
        "--output",
        "json",
        "--per-page",
        String(GITLAB_ISSUE_LIST_LIMIT),
        "--order",
        input.sort === "created" ? "created_at" : "updated_at",
        "--sort",
        "desc",
        ...(input.state === "closed" ? ["--closed"] : []),
      ];
      const result = await runProcess("glab", args, {
        ...options,
        maxBufferBytes: GITLAB_ISSUE_LIST_MAX_BYTES,
      });
      return parseGlabIssueList(result.stdout, input.project);
    });

  const getIssue: GitLabCliShape["getIssue"] = (input) =>
    runGlab("getIssue", input.project.host, DEFAULT_TIMEOUT_MS, async (options) => {
      const args = [
        "issue",
        "view",
        String(input.number),
        "--repo",
        gitlabProjectWebUrl(input.project),
        "--output",
        "json",
      ];
      const result = await runProcess("glab", args, options);
      const issue = parseGlabIssue(
        parseJson(result.stdout, "getIssue", input.project.host),
        input.project,
      );
      if (!issue || issue.number !== input.number) {
        throw new GitLabCliError({
          operation: "getIssue",
          host: input.project.host,
          detail: `GitLab issue #${input.number} could not be read.`,
          reason: "not-found",
        });
      }
      return issue;
    });

  const isAuthenticatedHost: GitLabCliShape["isAuthenticatedHost"] = (input) =>
    runGlab("isAuthenticatedHost", input.host, AUTH_STATUS_TIMEOUT_MS, async (options) => {
      const result = await runProcess("glab", ["auth", "status", "--hostname", input.host], {
        ...options,
        allowNonZeroExit: true,
      });
      return result.code === 0 && !result.timedOut;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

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
      catch: (error) => normalizeGitLabMergeRequestCliError(input.operation, error),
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
    listIssues,
    getIssue,
    isAuthenticatedHost,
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
