import { describe, expect, it } from "vitest";

import {
  gitLabRepositoryKey,
  isGitLabHost,
  parseGitLabMergeRequestUrl,
  parseGitLabRemoteUrl,
  parseGitLabRepositoryKey,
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
