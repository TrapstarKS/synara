/**
 * Pure mappers from GitLab REST JSON (as printed by `glab ... --output json` and `glab api`) into
 * the provider-neutral pull request shapes the PR panel consumes. Everything here is untrusted
 * provider output, so every field is read defensively and malformed entries are dropped.
 */
import type {
  GitPullRequestCheck,
  GitPullRequestCheckStatus,
  GitPullRequestComment,
  GitPullRequestMergeability,
  PullRequestActor,
  PullRequestCheck,
  PullRequestComment,
  PullRequestCommit,
  PullRequestLabel,
  PullRequestMergeCapabilities,
  PullRequestState,
} from "@synara/contracts";

import type { GitHubPullRequestDetailData, GitHubPullRequestSummary } from "./Services/GitHubCli";

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function parseGitLabJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export interface GitLabMergeRequest {
  readonly summary: GitHubPullRequestSummary;
  readonly projectId: number | null;
  readonly headPipeline: {
    readonly id: number;
    readonly status: string | null;
    readonly url: string | null;
  } | null;
  readonly detailedMergeStatus: string | null;
  readonly raw: JsonRecord;
}

function mapState(value: unknown): PullRequestState {
  switch (value) {
    case "merged":
      return "merged";
    case "closed":
    case "locked":
      return "closed";
    default:
      return "open";
  }
}

const UNSETTLED_MERGE_STATUSES = new Set([
  "checking",
  "unchecked",
  "preparing",
  "approvals_syncing",
]);

/** GitHub's "mergeable" means "no conflicts"; approvals and pipelines are reported elsewhere. */
function mapMergeability(raw: JsonRecord): GitPullRequestMergeability {
  const detailed = str(raw.detailed_merge_status);
  if (raw.has_conflicts === true || detailed === "conflict") return "conflicting";
  if (detailed && UNSETTLED_MERGE_STATUSES.has(detailed)) return "unknown";
  return raw.has_conflicts === false ? "mergeable" : "unknown";
}

/** `changes_count` is a string and saturates as "1000+", which is not an exact count. */
function mapChangedFiles(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function mapGitLabMergeRequest(value: unknown): GitLabMergeRequest | null {
  const raw = asRecord(value);
  if (!raw) return null;
  const number = positiveInt(raw.iid);
  const title = str(raw.title);
  const url = str(raw.web_url);
  const baseRefName = str(raw.target_branch);
  const headRefName = str(raw.source_branch);
  if (!number || !title || !url || !baseRefName || !headRefName) return null;

  const pipeline = asRecord(raw.head_pipeline) ?? asRecord(raw.pipeline);
  const pipelineId = positiveInt(pipeline?.id);
  const sourceProject = positiveInt(raw.source_project_id);
  const targetProject = positiveInt(raw.target_project_id);
  return {
    summary: {
      number,
      title,
      url,
      baseRefName,
      headRefName,
      state: mapState(raw.state),
      isDraft: raw.draft === true || raw.work_in_progress === true,
      mergeability: mapMergeability(raw),
      additions: null,
      deletions: null,
      changedFiles: mapChangedFiles(raw.changes_count),
      isCrossRepository:
        sourceProject !== null && targetProject !== null && sourceProject !== targetProject,
      updatedAt: str(raw.updated_at),
    },
    projectId: positiveInt(raw.target_project_id) ?? positiveInt(raw.project_id),
    headPipeline: pipelineId
      ? { id: pipelineId, status: str(pipeline?.status), url: str(pipeline?.web_url) }
      : null,
    detailedMergeStatus: str(raw.detailed_merge_status),
    raw,
  };
}

export function mapGitLabMergeRequestList(value: unknown): GitLabMergeRequest[] {
  return asArray(value).flatMap((entry) => {
    const mapped = mapGitLabMergeRequest(entry);
    return mapped ? [mapped] : [];
  });
}

export function mapGitLabCiStatus(
  status: string | null,
  allowFailure = false,
): GitPullRequestCheckStatus {
  switch (status) {
    case "success":
      return "success";
    case "failed":
      return allowFailure ? "neutral" : "failure";
    case "canceled":
    case "canceling":
      return "cancelled";
    case "skipped":
      return "skipped";
    case "manual":
      return "neutral";
    default:
      // created, pending, running, preparing, waiting_for_resource, scheduled, or unknown.
      return "pending";
  }
}

export function mapGitLabPipelineJobs(value: unknown): PullRequestCheck[] {
  return asArray(value).flatMap((entry) => {
    const job = asRecord(entry);
    const name = str(job?.name);
    if (!job || !name) return [];
    const stage = str(job.stage);
    return [
      {
        name,
        status: mapGitLabCiStatus(str(job.status), job.allow_failure === true),
        description: stage,
        url: str(job.web_url),
        startedAt: str(job.started_at),
        completedAt: str(job.finished_at),
      },
    ];
  });
}

/** Fallback when the job list is unavailable: one check for the whole head pipeline. */
export function gitLabPipelineCheck(
  pipeline: NonNullable<GitLabMergeRequest["headPipeline"]>,
): PullRequestCheck {
  return {
    name: "pipeline",
    status: mapGitLabCiStatus(pipeline.status),
    description: null,
    url: pipeline.url,
    startedAt: null,
    completedAt: null,
  };
}

export function toGitPullRequestCheck(check: PullRequestCheck): GitPullRequestCheck {
  return { name: check.name, status: check.status, url: check.url };
}

function mapActor(value: unknown): PullRequestActor | null {
  const actor = asRecord(value);
  const login = str(actor?.username);
  if (!actor || !login) return null;
  return {
    login,
    name: str(actor.name),
    avatarUrl: str(actor.avatar_url),
    url: str(actor.web_url),
  };
}

function noteUrl(mergeRequestUrl: string, noteId: number): string {
  return `${mergeRequestUrl}#note_${noteId}`;
}

export interface GitLabDiscussionComments {
  /** Every user-authored note, for the detail timeline. */
  readonly comments: PullRequestComment[];
  /** Root notes of unresolved resolvable threads, mirroring GitHub's unresolved review threads. */
  readonly unresolved: GitPullRequestComment[];
}

export function mapGitLabDiscussions(
  value: unknown,
  mergeRequestUrl: string,
): GitLabDiscussionComments {
  const comments: PullRequestComment[] = [];
  const unresolved: GitPullRequestComment[] = [];
  for (const entry of asArray(value)) {
    const notes = asArray(asRecord(entry)?.notes).flatMap((note) => {
      const record = asRecord(note);
      return record && record.system !== true ? [record] : [];
    });
    notes.forEach((note, index) => {
      const id = positiveInt(note.id);
      const createdAt = str(note.created_at);
      if (!id || !createdAt) return;
      const position = asRecord(note.position);
      const path = str(position?.new_path) ?? str(position?.old_path);
      const author = mapActor(note.author);
      const url = noteUrl(mergeRequestUrl, id);
      comments.push({
        id: String(id),
        kind: note.type === "DiffNote" ? "review-comment" : "issue-comment",
        author,
        body: typeof note.body === "string" ? note.body : "",
        createdAt,
        updatedAt: str(note.updated_at),
        url,
        path,
        reviewState: null,
      });
      if (index === 0 && note.resolvable === true && note.resolved !== true) {
        unresolved.push({
          id: String(id),
          author: author?.login ?? null,
          body: typeof note.body === "string" ? note.body : "",
          path,
          url,
          createdAt,
        });
      }
    });
  }
  return { comments, unresolved };
}

export function mapGitLabCommits(value: unknown): PullRequestCommit[] {
  return asArray(value).flatMap((entry) => {
    const commit = asRecord(entry);
    const oid = str(commit?.id);
    const committedDate = str(commit?.committed_date) ?? str(commit?.created_at);
    if (!commit || !oid || !committedDate) return [];
    const message = typeof commit.message === "string" ? commit.message : "";
    const newline = message.indexOf("\n");
    return [
      {
        oid,
        messageHeadline:
          str(commit.title) ?? (newline < 0 ? message : message.slice(0, newline)).trim(),
        messageBody: newline < 0 ? "" : message.slice(newline + 1).trim(),
        committedDate,
        authors: [{ login: null, name: str(commit.author_name), avatarUrl: null, url: null }],
      },
    ];
  });
}

/**
 * GitLab picks merge commit vs fast-forward per project, so "merge" is always the project's own
 * method. Rebase stays off: GitLab rebases as a separate step rather than as a merge method.
 */
export function mapGitLabMergeCapabilities(value: unknown): PullRequestMergeCapabilities {
  const project = asRecord(value);
  return {
    merge: true,
    squash: str(project?.squash_option) !== "never",
    rebase: false,
    deleteBranchOnMerge: project?.remove_source_branch_after_merge === true,
  };
}

function mapLabels(value: unknown): PullRequestLabel[] {
  return asArray(value).flatMap((label) => {
    const name = typeof label === "string" ? str(label) : str(asRecord(label)?.name);
    return name ? [{ name, color: null }] : [];
  });
}

/** Detail fields that come from the merge request object itself (checks/comments/commits are separate reads). */
export function mapGitLabMergeRequestDetail(
  mergeRequest: GitLabMergeRequest,
): Omit<GitHubPullRequestDetailData, "checks" | "comments" | "commits"> {
  const { raw, summary } = mergeRequest;
  const createdAt = str(raw.created_at) ?? summary.updatedAt ?? new Date(0).toISOString();
  return {
    number: summary.number,
    title: summary.title,
    body: typeof raw.description === "string" ? raw.description : "",
    url: summary.url,
    author: mapActor(raw.author),
    state: summary.state ?? "open",
    isDraft: summary.isDraft ?? false,
    mergeable: mergeRequest.detailedMergeStatus,
    mergeability: summary.mergeability ?? "unknown",
    mergeStateStatus: null,
    reviewDecision: null,
    // GitLab's merge request object carries no line counts; the diff tab shows real totals.
    additions: 0,
    deletions: 0,
    changedFiles: summary.changedFiles ?? 0,
    headBranch: summary.headRefName,
    baseBranch: summary.baseRefName,
    createdAt,
    updatedAt: summary.updatedAt ?? createdAt,
    mergedAt: str(raw.merged_at),
    closedAt: str(raw.closed_at),
    maintainerCanModify: raw.allow_collaboration === true,
    reviewers: asArray(raw.reviewers).flatMap((reviewer) => {
      const actor = mapActor(reviewer);
      return actor ? [actor] : [];
    }),
    labels: mapLabels(raw.labels),
  };
}
