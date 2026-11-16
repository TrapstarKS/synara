// FILE: githubUpdateFeed.test.ts
// Purpose: Verifies GitHub release fallback URL helpers for desktop updates.
// Layer: Desktop update tests

import { describe, expect, it } from "vitest";

import {
  buildGitHubReleasesPageUrl,
  resolveGitHubUpdateSource,
  resolveUpdateReleasesPageUrl,
} from "./githubUpdateFeed";

describe("resolveGitHubUpdateSource", () => {
  it("returns null for non-github providers", () => {
    expect(resolveGitHubUpdateSource({ provider: "generic" })).toBeNull();
  });

  it("normalizes a github source with default host and protocol", () => {
    expect(
      resolveGitHubUpdateSource({
        provider: "github",
        owner: "openai",
        repo: "codex",
      }),
    ).toEqual({
      owner: "openai",
      repo: "codex",
      host: "github.com",
      protocol: "https",
    });
  });
});

describe("buildGitHubReleasesPageUrl", () => {
  it("points the manual fallback at the latest release page by default", () => {
    expect(
      buildGitHubReleasesPageUrl({
        owner: "openai",
        repo: "codex",
        host: "github.com",
        protocol: "https",
      }),
    ).toBe("https://github.com/openai/codex/releases/latest");
  });

  it("can point at a specific tag when one is known", () => {
    expect(
      buildGitHubReleasesPageUrl(
        {
          owner: "openai",
          repo: "codex",
          host: "github.com",
          protocol: "https",
        },
        "v0.0.31",
      ),
    ).toBe("https://github.com/openai/codex/releases/tag/v0.0.31");
  });
});

describe("resolveUpdateReleasesPageUrl", () => {
  it("uses the GitHub latest release page for github feeds", () => {
    expect(
      resolveUpdateReleasesPageUrl({ provider: "github", owner: "openai", repo: "codex" }),
    ).toBe("https://github.com/openai/codex/releases/latest");
  });

  it("points the default GitLab feed at the latest release downloads", () => {
    expect(
      resolveUpdateReleasesPageUrl({
        provider: "generic",
        url: "https://gitlab.com/api/v4/projects/87841179/packages/generic/synara-desktop/latest/",
      }),
    ).toBe("https://gitlab.com/NotTrap/synara/-/releases/permalink/latest");
  });

  it.each([
    ["https://gitlab.com", "123456"],
    ["https://gitlab.example.com", "87841179"],
  ])("preserves the project fallback for numeric IDs on %s", (origin, projectId) => {
    expect(
      resolveUpdateReleasesPageUrl({
        provider: "generic",
        url: `${origin}/api/v4/projects/${projectId}/packages/generic/desktop/latest/`,
      }),
    ).toBe(`${origin}/projects/${projectId}`);
  });

  it("resolves encoded GitLab project paths including subgroups", () => {
    expect(
      resolveUpdateReleasesPageUrl({
        provider: "generic",
        url: "https://gitlab.example.com/api/v4/projects/team%2Fapps%2fsynara/packages/generic/desktop/latest/",
      }),
    ).toBe("https://gitlab.example.com/team/apps/synara/-/releases/permalink/latest");
  });

  it.each(["team%2F..%2Fother", "team%2F%2Fevil.example.com", "team%2Fapp%23fragment", "%ZZ"])(
    "rejects malformed or unsafe encoded project paths: %s",
    (projectId) => {
      expect(
        resolveUpdateReleasesPageUrl({
          provider: "generic",
          url: `https://gitlab.com/api/v4/projects/${projectId}/packages/generic/desktop/latest/`,
        }),
      ).toBeNull();
    },
  );

  it("rejects an insecure GitLab generic feed", () => {
    expect(
      resolveUpdateReleasesPageUrl({
        provider: "generic",
        url: "http://gitlab.com/api/v4/projects/87841179/packages/generic/synara-desktop/latest/",
      }),
    ).toBeNull();
  });

  it("returns null for mock and unknown generic feeds", () => {
    expect(
      resolveUpdateReleasesPageUrl({ provider: "generic", url: "http://localhost:3000" }),
    ).toBeNull();
    expect(resolveUpdateReleasesPageUrl({ provider: "generic", url: "not a url" })).toBeNull();
    expect(resolveUpdateReleasesPageUrl(null)).toBeNull();
  });
});
