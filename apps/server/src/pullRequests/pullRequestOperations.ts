import type { OrchestrationProject, PullRequestDetail } from "@synara/contracts";
import { githubAvatarUrlForLogin } from "@synara/shared/githubAvatar";
import {
  gitLabRepositoryKey,
  parseGitLabRepositoryKey,
  type GitLabRepository,
} from "@synara/shared/gitlabRepository";
import { Effect } from "effect";

import type { GitHubCliShape } from "../git/Services/GitHubCli";
import type { GitLabCliShape } from "../git/Services/GitLabCli";
import type { ProjectPullRequestPinsShape } from "../persistence/Services/ProjectPullRequestPins";
import { isPullRequestMergeMethodAllowed } from "../pullRequests.logic";
import type { PullRequestServiceShape } from "./Services/PullRequestService";

type PullRequestOperations = Pick<
  PullRequestServiceShape,
  "detail" | "diff" | "action" | "comment" | "editTitle" | "setPinned" | "updateBranch"
>;

export interface PullRequestGitLabDependencies {
  readonly cli: GitLabCliShape;
  /** GitLab projects configured by the workspace's remotes; the only ones a request may target. */
  readonly resolveProjectRepositories: (
    project: OrchestrationProject,
  ) => Effect.Effect<ReadonlyArray<GitLabRepository>, unknown>;
}

export function makePullRequestOperations(dependencies: {
  github: GitHubCliShape;
  /** Absent means GitLab repository keys are rejected like any other unknown repository. */
  gitlab?: PullRequestGitLabDependencies;
  pins: ProjectPullRequestPinsShape;
  findProject: (
    projectId: Parameters<PullRequestServiceShape["detail"]>[0]["projectId"],
  ) => Effect.Effect<OrchestrationProject, unknown>;
  validateRepository: (repository: string) => Effect.Effect<string, Error>;
  validateProjectRepository: (
    project: OrchestrationProject,
    repository: string,
  ) => Effect.Effect<string, unknown>;
  loadMergeCapabilities: (
    cwd: string,
    repository: string,
  ) => Effect.Effect<PullRequestDetail["mergeCapabilities"], unknown>;
  withGitHubRead: GitHubCliShape["withRead"];
  /** Short server cache around a validated detail read; honours `forceRefresh`. */
  cacheDetail: (
    input: { projectId: string; repository: string; number: number; forceRefresh: boolean },
    load: Effect.Effect<PullRequestDetail, unknown>,
  ) => Effect.Effect<PullRequestDetail, unknown>;
  /** `wholeRepository` covers stacked merges, which change every PR below the merged one. */
  finalizeMutationCaches: (
    repository: string,
    number: number,
    options: { readonly wholeRepository: boolean },
  ) => Effect.Effect<void, never>;
}): PullRequestOperations {
  /**
   * GitLab keys (`host/group/project`) never parse as GitHub `owner/repo`, so every operation can
   * branch on the key alone. The key must match one of the project's own GitLab remotes, which
   * keeps a crafted request from pointing `glab` at an arbitrary host.
   */
  const resolveGitLabTarget = (project: OrchestrationProject, repositoryInput: string) => {
    const requested = parseGitLabRepositoryKey(repositoryInput);
    if (!requested) return Effect.succeed(null);
    const gitlab = dependencies.gitlab;
    if (!gitlab) {
      return Effect.fail(new Error("GitLab merge requests are not available in this server."));
    }
    const requestedKey = gitLabRepositoryKey(requested).toLowerCase();
    return gitlab.resolveProjectRepositories(project).pipe(
      Effect.flatMap((repositories) => {
        const repository = repositories.find(
          (candidate) => gitLabRepositoryKey(candidate).toLowerCase() === requestedKey,
        );
        return repository
          ? Effect.succeed({ cli: gitlab.cli, repository, key: gitLabRepositoryKey(repository) })
          : Effect.fail(new Error("The GitLab project is not a remote of this project."));
      }),
    );
  };

  const loadDetail = (project: OrchestrationProject, repositoryInput: string, number: number) =>
    Effect.gen(function* () {
      const repository = yield* dependencies.validateProjectRepository(project, repositoryInput);
      const [owner = "", repo = ""] = repository.split("/");
      const [detail, mergeCapabilities, reviewCommentsResult, stackResult] = yield* Effect.all(
        [
          dependencies.withGitHubRead(
            dependencies.github.getPullRequestDetail({
              cwd: project.workspaceRoot,
              repository,
              number,
            }),
          ),
          dependencies.loadMergeCapabilities(project.workspaceRoot, repository),
          dependencies
            .withGitHubRead(
              dependencies.github.getPullRequestReviewComments({
                cwd: project.workspaceRoot,
                host: "github.com",
                owner,
                repo,
                number,
              }),
            )
            .pipe(
              Effect.map((result) => ({ ...result, incomplete: false })),
              Effect.catch(() =>
                Effect.succeed({ comments: [], truncated: false, incomplete: true }),
              ),
            ),
          dependencies
            .withGitHubRead(
              dependencies.github.getPullRequestStack({
                cwd: project.workspaceRoot,
                repository,
                number,
              }),
            )
            .pipe(
              Effect.map((stack) => ({ stack, incomplete: false as const })),
              Effect.catch(() => Effect.succeed({ stack: null, incomplete: true as const })),
            ),
        ],
        { concurrency: 4 },
      );
      const comments = [
        ...detail.comments,
        ...reviewCommentsResult.comments.map((comment) => ({
          id: comment.id,
          kind: "review-comment" as const,
          author: comment.author
            ? {
                login: comment.author,
                name: null,
                avatarUrl: githubAvatarUrlForLogin(comment.author),
                url: null,
              }
            : null,
          body: comment.body,
          createdAt: comment.createdAt ?? detail.updatedAt,
          updatedAt: null,
          url: comment.url,
          path: comment.path,
          reviewState: null,
        })),
      ].toSorted((left, right) => left.createdAt.localeCompare(right.createdAt));
      return {
        projectId: project.id,
        projectTitle: project.title,
        workspaceRoot: project.workspaceRoot,
        repository,
        ...detail,
        comments,
        commentsTruncated: reviewCommentsResult.truncated,
        commentsIncomplete: reviewCommentsResult.incomplete,
        mergeCapabilities,
        stack: stackResult.stack,
        stackMetadataIncomplete: stackResult.incomplete,
      } satisfies PullRequestDetail;
    });

  const detail: PullRequestServiceShape["detail"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      const gitlab = yield* resolveGitLabTarget(project, input.repository);
      if (gitlab) {
        return yield* dependencies.cacheDetail(
          {
            projectId: project.id,
            repository: gitlab.key,
            number: input.number,
            forceRefresh: input.forceRefresh === true,
          },
          gitlab.cli
            .getMergeRequestDetail({
              cwd: project.workspaceRoot,
              repository: gitlab.repository,
              number: input.number,
            })
            .pipe(
              Effect.map(
                (detail): PullRequestDetail => ({
                  projectId: project.id,
                  projectTitle: project.title,
                  workspaceRoot: project.workspaceRoot,
                  repository: gitlab.key,
                  ...detail,
                }),
              ),
            ),
        );
      }
      // Validate before touching the cache so a crafted repository never reads a cached entry.
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      return yield* dependencies.cacheDetail(
        {
          projectId: project.id,
          repository,
          number: input.number,
          forceRefresh: input.forceRefresh === true,
        },
        loadDetail(project, repository, input.number),
      );
    });

  const diff: PullRequestServiceShape["diff"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      const gitlab = yield* resolveGitLabTarget(project, input.repository);
      if (gitlab) {
        return yield* gitlab.cli.getMergeRequestDiff({
          cwd: project.workspaceRoot,
          repository: gitlab.repository,
          number: input.number,
        });
      }
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      return yield* dependencies.withGitHubRead(
        dependencies.github.getPullRequestDiff({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
        }),
      );
    });

  const action: PullRequestServiceShape["action"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      const gitlab = yield* resolveGitLabTarget(project, input.repository);
      if (gitlab) {
        if (input.action === "approve") {
          return yield* Effect.fail(new Error("Approving GitLab merge requests is not supported."));
        }
        // GitLab has no rebase merge method; squash is checked by GitLab itself.
        if (input.action === "merge" && input.mergeMethod === "rebase") {
          return yield* Effect.fail(new Error("GitLab does not support the rebase merge method."));
        }
        const result = yield* gitlab.cli
          .runMergeRequestAction({
            cwd: project.workspaceRoot,
            repository: gitlab.repository,
            number: input.number,
            action: input.action,
            ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
          })
          .pipe(
            Effect.ensuring(
              dependencies.finalizeMutationCaches(gitlab.key, input.number, {
                wholeRepository: false,
              }),
            ),
          );
        return {
          projectId: project.id,
          repository: gitlab.key,
          number: input.number,
          workspaceRoot: project.workspaceRoot,
          mergeOutcome: result.mergeOutcome,
        };
      }
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      if (input.action === "merge") {
        const mergeMethod = input.mergeMethod ?? "merge";
        // These reads authorize a user mutation, so they bypass the background pause.
        const capabilities = yield* dependencies.github.getRepositoryMergeCapabilities({
          cwd: project.workspaceRoot,
          repository,
        });
        if (!isPullRequestMergeMethodAllowed(capabilities, mergeMethod)) {
          return yield* Effect.fail(
            new Error(`The repository does not allow the ${mergeMethod} merge method.`),
          );
        }
        yield* dependencies.github.getPullRequestStack({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
        });
      }
      const result = yield* dependencies.github
        .runPullRequestAction({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
          action: input.action,
          ...(input.mergeMethod ? { mergeMethod: input.mergeMethod } : {}),
        })
        .pipe(
          Effect.ensuring(
            dependencies.finalizeMutationCaches(repository, input.number, {
              wholeRepository: input.action === "merge",
            }),
          ),
        );
      return {
        projectId: project.id,
        repository,
        number: input.number,
        workspaceRoot: project.workspaceRoot,
        mergeOutcome: result.mergeOutcome,
      };
    });

  const comment: PullRequestServiceShape["comment"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      const gitlab = yield* resolveGitLabTarget(project, input.repository);
      if (gitlab) {
        yield* gitlab.cli
          .commentOnMergeRequest({
            cwd: project.workspaceRoot,
            repository: gitlab.repository,
            number: input.number,
            body: input.body,
          })
          .pipe(
            Effect.ensuring(
              dependencies.finalizeMutationCaches(gitlab.key, input.number, {
                wholeRepository: false,
              }),
            ),
          );
        return {
          projectId: project.id,
          repository: gitlab.key,
          number: input.number,
          workspaceRoot: project.workspaceRoot,
          mergeOutcome: null,
        };
      }
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      yield* dependencies.github
        .commentOnPullRequest({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
          body: input.body,
        })
        .pipe(
          Effect.ensuring(
            dependencies.finalizeMutationCaches(repository, input.number, {
              wholeRepository: false,
            }),
          ),
        );
      return {
        projectId: project.id,
        repository,
        number: input.number,
        workspaceRoot: project.workspaceRoot,
        mergeOutcome: null,
      };
    });

  const editTitle: PullRequestServiceShape["editTitle"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      if (parseGitLabRepositoryKey(input.repository)) {
        return yield* Effect.fail(new Error("Renaming GitLab merge requests is not supported."));
      }
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      yield* dependencies.github
        .editPullRequestTitle({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
          title: input.title,
        })
        .pipe(
          Effect.ensuring(
            dependencies.finalizeMutationCaches(repository, input.number, {
              wholeRepository: false,
            }),
          ),
        );
      return {
        projectId: project.id,
        repository,
        number: input.number,
        workspaceRoot: project.workspaceRoot,
        mergeOutcome: null,
      };
    });

  const setPinned: PullRequestServiceShape["setPinned"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      // Clearing an orphaned pin intentionally requires only a valid canonical repository key.
      const repository = yield* input.isPinned
        ? dependencies.validateProjectRepository(project, input.repository)
        : dependencies.validateRepository(input.repository);
      yield* dependencies.pins.setPinned({
        projectId: project.id,
        repositoryKey: repository.toLowerCase(),
        number: input.number,
        isPinned: input.isPinned,
      });
      return {
        projectId: project.id,
        repository,
        number: input.number,
        isPinned: input.isPinned,
      };
    });

  const updateBranch: PullRequestServiceShape["updateBranch"] = (input) =>
    Effect.gen(function* () {
      const project = yield* dependencies.findProject(input.projectId);
      const repository = yield* dependencies.validateProjectRepository(project, input.repository);
      yield* dependencies.github
        .updatePullRequestBranch({
          cwd: project.workspaceRoot,
          repository,
          number: input.number,
        })
        .pipe(
          Effect.ensuring(
            dependencies.finalizeMutationCaches(repository, input.number, {
              wholeRepository: false,
            }),
          ),
        );
    });

  return { detail, diff, action, comment, editTitle, setPinned, updateBranch };
}
