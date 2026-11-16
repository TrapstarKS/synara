// FILE: githubUpdateFeed.ts
// Purpose: Derives human-facing release URLs from electron-updater config.
// Layer: Desktop update utility
// Exports: resolveGitHubUpdateSource, buildGitHubReleasesPageUrl, resolveUpdateReleasesPageUrl

type GitHubUpdateSource = {
  readonly owner: string;
  readonly repo: string;
  readonly host: string;
  readonly protocol: "http" | "https";
};

function normalizeGitHubProtocol(protocol: string | undefined): "http" | "https" {
  return protocol === "http" ? "http" : "https";
}

export function resolveGitHubUpdateSource(
  rawConfig: Record<string, string> | null,
): GitHubUpdateSource | null {
  if (rawConfig?.provider !== "github") {
    return null;
  }

  const owner = rawConfig.owner?.trim();
  const repo = rawConfig.repo?.trim();
  if (!owner || !repo) {
    return null;
  }

  return {
    owner,
    repo,
    host: rawConfig.host?.trim() || "github.com",
    protocol: normalizeGitHubProtocol(rawConfig.protocol?.trim()),
  };
}

// Human-facing releases page used only by the manual-download fallback.
export function buildGitHubReleasesPageUrl(source: GitHubUpdateSource, tag?: string): string {
  const path =
    tag && tag.trim().length > 0
      ? `/${source.owner}/${source.repo}/releases/tag/${tag.trim()}`
      : `/${source.owner}/${source.repo}/releases/latest`;
  return new URL(path, `${source.protocol}://${source.host}`).toString();
}

const GITLAB_GENERIC_PACKAGE_PATH = /^\/api\/v4\/projects\/([^/]+)\/packages\/generic\//;

// Manual-download fallback for the configured feed: release pages when the
// project path is known, otherwise the owning GitLab project page.
export function resolveUpdateReleasesPageUrl(
  rawConfig: Record<string, string> | null,
): string | null {
  const githubSource = resolveGitHubUpdateSource(rawConfig);
  if (githubSource !== null) return buildGitHubReleasesPageUrl(githubSource);
  if (rawConfig?.provider !== "generic" || !rawConfig.url) return null;

  let feedUrl: URL;
  try {
    feedUrl = new URL(rawConfig.url.trim());
  } catch {
    return null;
  }
  const projectId = GITLAB_GENERIC_PACKAGE_PATH.exec(feedUrl.pathname)?.[1];
  if (feedUrl.protocol !== "https:" || !projectId) return null;
  if (feedUrl.origin === "https://gitlab.com" && projectId === "87841179") {
    return "https://gitlab.com/NotTrap/synara/-/releases/permalink/latest";
  }

  let projectPath: string[];
  try {
    projectPath = decodeURIComponent(projectId).split("/");
  } catch {
    return null;
  }
  if (projectPath.length > 1) {
    if (!projectPath.every((part) => /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(part))) return null;
    return new URL(
      `/${projectPath.join("/")}/-/releases/permalink/latest`,
      feedUrl.origin,
    ).toString();
  }
  return new URL(`/projects/${projectId}`, feedUrl.origin).toString();
}
