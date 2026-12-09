import { describe, expect, it } from "vitest";
import { confirmRemoteProject, suggestRemoteProject, type RemoteProjectCandidate } from "./model";

const candidate = (projectId: string, ...repositoryUrls: string[]): RemoteProjectCandidate => ({
  projectId,
  name: projectId,
  repositoryUrls,
});

describe("suggestRemoteProject", () => {
  it("suggests the remote project with the same repository identity and requires confirmation", () => {
    const remote = candidate("remote-id", "https://github.com/owner/repo");
    const suggestion = suggestRemoteProject({
      sourceRepositoryUrls: ["git@github.com:Owner/Repo.git"],
      remoteSupportsRepositoryIdentity: true,
      candidates: [candidate("other", "https://github.com/owner/other"), remote],
    });
    expect(suggestion).toEqual({
      kind: "suggested",
      identity: "github.com/owner/repo",
      candidate: remote,
      requiresConfirmation: true,
    });
    expect(confirmRemoteProject(suggestion, "remote-id")).toBe("remote-id");
    expect(confirmRemoteProject(suggestion, "other")).toBeNull();
  });

  it("returns no match for forks, unrelated repositories and an empty remote", () => {
    const source = { sourceRepositoryUrls: ["https://github.com/owner/repo"] };
    const noMatch = suggestRemoteProject({
      ...source,
      remoteSupportsRepositoryIdentity: true,
      candidates: [
        candidate("fork", "https://github.com/fork-owner/repo"),
        candidate("plain"),
        candidate("self-hosted", "https://git.example/owner/repo"),
      ],
    });
    expect(noMatch).toEqual({ kind: "none", reason: "no-match" });
    expect(confirmRemoteProject(noMatch, "fork")).toBeNull();
    expect(
      suggestRemoteProject({ ...source, remoteSupportsRepositoryIdentity: true, candidates: [] }),
    ).toEqual({ kind: "none", reason: "no-match" });
  });

  it("never matches when the source or the remote cannot establish an identity", () => {
    const candidates = [candidate("remote-id", "https://github.com/owner/repo")];
    expect(
      suggestRemoteProject({
        sourceRepositoryUrls: ["https://github.com/owner/repo"],
        remoteSupportsRepositoryIdentity: false,
        candidates,
      }),
    ).toEqual({ kind: "none", reason: "identity-unsupported" });
    for (const sourceRepositoryUrls of [
      [],
      ["not a url"],
      ["https://github.com/owner/repo", "https://github.com/fork-owner/repo"],
    ])
      expect(
        suggestRemoteProject({
          sourceRepositoryUrls,
          remoteSupportsRepositoryIdentity: true,
          candidates,
        }),
      ).toEqual({ kind: "none", reason: "source-identity-unknown" });
  });

  it("skips remote projects with several remotes and asks the user to choose among duplicates", () => {
    const first = candidate("first", "https://github.com/owner/repo");
    const second = candidate("second", "git@github.com:owner/repo.git");
    const suggestion = suggestRemoteProject({
      sourceRepositoryUrls: ["https://github.com/owner/repo"],
      remoteSupportsRepositoryIdentity: true,
      candidates: [
        candidate("multi", "https://github.com/owner/repo", "https://github.com/fork-owner/repo"),
        first,
        second,
        first,
      ],
    });
    expect(suggestion).toEqual({
      kind: "ambiguous",
      identity: "github.com/owner/repo",
      candidates: [first, second],
      requiresConfirmation: true,
    });
    expect(confirmRemoteProject(suggestion, "second")).toBe("second");
    expect(confirmRemoteProject(suggestion, "multi")).toBeNull();
  });
});
