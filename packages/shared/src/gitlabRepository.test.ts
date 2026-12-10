import { describe, expect, it } from "vitest";

import {
  gitLabRepositoryKey,
  gitlabProjectWebUrl,
  gitlabRepositoryReference,
  isGitLabHost,
  isGitLabRepositoryReference,
  isLikelyGitLabHost,
  parseGitLabMergeRequestUrl,
  parseGitLabProjectRemoteUrl,
  parseGitLabRemoteUrl,
  parseGitLabRepositoryKey,
  parseGitLabRepositoryReference,
} from "./gitlabRepository";

describe("isGitLabHost", () => {
  it.each([
    ["gitlab.com", true],
    ["GitLab.com", true],
    ["altssh.gitlab.com", true],
    ["gitlab.example.org", true],
    ["code.gitlab.example.org", true],
    ["github.com", false],
    ["mygitlab.example.org", false],
    ["", false],
  ])("%s -> %s", (host, expected) => {
    expect(isGitLabHost(host)).toBe(expected);
  });
});

describe("parseGitLabRemoteUrl", () => {
  it.each([
    ["https://gitlab.com/acme/widgets.git", { host: "gitlab.com", path: "acme/widgets" }],
    [
      "https://gitlab.com/acme/platform/widgets",
      { host: "gitlab.com", path: "acme/platform/widgets" },
    ],
    [
      "https://user:token@gitlab.com/acme/widgets.git",
      { host: "gitlab.com", path: "acme/widgets" },
    ],
    ["git@gitlab.com:acme/widgets.git", { host: "gitlab.com", path: "acme/widgets" }],
    ["ssh://git@gitlab.com/acme/widgets.git", { host: "gitlab.com", path: "acme/widgets" }],
    [
      "ssh://git@altssh.gitlab.com:443/acme/widgets.git",
      { host: "gitlab.com", path: "acme/widgets" },
    ],
    [
      "git@gitlab.example.org:team/sub/widgets.git",
      { host: "gitlab.example.org", path: "team/sub/widgets" },
    ],
    [
      "https://gitlab.example.org:8443/team/widgets",
      { host: "gitlab.example.org:8443", path: "team/widgets" },
    ],
  ])("parses %s", (url, expected) => {
    expect(parseGitLabRemoteUrl(url)).toEqual(expected);
  });

  it.each([
    "https://github.com/acme/widgets.git",
    "git@github.com:acme/widgets.git",
    "https://gitlab.com/acme",
    "file:///tmp/gitlab/acme/widgets",
    "/tmp/gitlab.com/acme/widgets",
    "",
    null,
  ])("rejects %s", (url) => {
    expect(parseGitLabRemoteUrl(url)).toBeNull();
  });
});

describe("GitLab repository keys", () => {
  it("round-trips nested groups", () => {
    const repository = { host: "gitlab.com", path: "acme/platform/widgets" };
    expect(parseGitLabRepositoryKey(gitLabRepositoryKey(repository))).toEqual(repository);
  });

  it("never parses a GitHub owner/repo key", () => {
    expect(parseGitLabRepositoryKey("acme/widgets")).toBeNull();
    expect(parseGitLabRepositoryKey("gitlab/widgets")).toBeNull();
  });
});

describe("parseGitLabMergeRequestUrl", () => {
  it.each([
    [
      "https://gitlab.com/acme/widgets/-/merge_requests/42",
      { host: "gitlab.com", path: "acme/widgets", number: 42 },
    ],
    [
      "https://gitlab.example.org/team/sub/widgets/-/merge_requests/7/diffs?view=inline",
      { host: "gitlab.example.org", path: "team/sub/widgets", number: 7 },
    ],
  ])("parses %s", (url, expected) => {
    expect(parseGitLabMergeRequestUrl(url)).toEqual(expected);
  });

  it.each([
    "https://github.com/acme/widgets/pull/42",
    "https://gitlab.com/acme/widgets/-/issues/42",
    "https://gitlab.com/acme/widgets/-/merge_requests/0",
    "not a url",
  ])("rejects %s", (url) => {
    expect(parseGitLabMergeRequestUrl(url)).toBeNull();
  });
});

describe("parseGitLabProjectRemoteUrl", () => {
  it.each([
    ["git@gitlab.com:acme/app.git", { host: "gitlab.com", path: "acme/app" }],
    ["https://gitlab.com/acme/app.git", { host: "gitlab.com", path: "acme/app" }],
    ["https://gitlab.com/acme/app", { host: "gitlab.com", path: "acme/app" }],
    // Nested groups keep every segment.
    [
      "git@gitlab.example.com:group/sub/team/app.git",
      { host: "gitlab.example.com", path: "group/sub/team/app" },
    ],
    [
      "https://gitlab.example.com/group/sub/app.git/",
      { host: "gitlab.example.com", path: "group/sub/app" },
    ],
    // SSH ports are not web ports; HTTP(S) ports are.
    [
      "ssh://git@gitlab.example.com:2222/group/sub/app.git",
      { host: "gitlab.example.com", path: "group/sub/app" },
    ],
    [
      "https://git.example.com:8443/group/app.git",
      { host: "git.example.com:8443", path: "group/app" },
    ],
    // Credentials never survive into the reference.
    [
      "https://oauth2:secret-token@GitLab.Example.com/Group/App.git",
      { host: "gitlab.example.com", path: "Group/App" },
    ],
  ])("parses %s", (url, expected) => {
    expect(parseGitLabProjectRemoteUrl(url)).toEqual(expected);
  });

  it.each([
    "",
    "git@github.com:acme/app.git",
    "https://github.com/acme/app.git",
    "https://gitlab.com/app",
    "file:///srv/git/app.git",
    "/srv/git/app.git",
    "C:\\repos\\app",
    "git@local-alias:acme/app.git",
    "https://gitlab.com/acme/../app",
    "https://gitlab.com/acme/app?x=1",
  ])("rejects %s", (url) => {
    expect(parseGitLabProjectRemoteUrl(url)).toBeNull();
  });
});

describe("isLikelyGitLabHost", () => {
  it("matches GitLab.com and hosts named after GitLab", () => {
    expect(isLikelyGitLabHost("gitlab.com")).toBe(true);
    expect(isLikelyGitLabHost("gitlab.example.com:8443")).toBe(true);
    expect(isLikelyGitLabHost("code.gitlab-ce.corp.net")).toBe(true);
    expect(isLikelyGitLabHost("git.example.com")).toBe(false);
    expect(isLikelyGitLabHost("bitbucket.org")).toBe(false);
  });
});

describe("GitLab repository references", () => {
  it("round-trips a nested-group project and builds its web URL", () => {
    const project = { host: "gitlab.example.com", path: "group/sub/app" };
    const reference = gitlabRepositoryReference(project);
    expect(reference).toBe("gitlab.example.com/group/sub/app");
    expect(parseGitLabRepositoryReference(reference)).toEqual(project);
    expect(gitlabProjectWebUrl(project)).toBe("https://gitlab.example.com/group/sub/app");
  });

  it("tells GitLab references from GitHub owner/repo", () => {
    expect(isGitLabRepositoryReference("gitlab.com/acme/app")).toBe(true);
    expect(isGitLabRepositoryReference("git.example.com:8443/acme/app")).toBe(true);
    expect(isGitLabRepositoryReference("acme/app")).toBe(false);
    expect(isGitLabRepositoryReference("acme/app.js")).toBe(false);
    expect(isGitLabRepositoryReference("github.com/acme/app")).toBe(false);
    expect(isGitLabRepositoryReference("gitlab.com/app")).toBe(false);
  });
});
