/**
 * GitLab repository identity helpers.
 *
 * A GitLab repository is addressed as `host/group[/subgroup...]/project`. That key always has at
 * least three segments and a dotted host, so it can never be mistaken for a GitHub `owner/repo`.
 */
export interface GitLabRepository {
  readonly host: string;
  readonly path: string;
}

export interface GitLabMergeRequestReference extends GitLabRepository {
  readonly number: number;
}

/** gitlab.com, its altssh endpoint, or a self-hosted host with a `gitlab` DNS label. */
export function isGitLabHost(host: string | null | undefined): boolean {
  const normalized = normalizeGitLabHost(host ?? "");
  return normalized === "gitlab.com" || normalized.split(".").includes("gitlab");
}

function normalizeGitLabHost(host: string): string {
  const normalized = host.trim().toLowerCase().replace(/\.$/, "");
  return normalized === "altssh.gitlab.com" ? "gitlab.com" : normalized;
}

function normalizeProjectPath(rawPath: string): string | null {
  const path = rawPath
    .replace(/[?#].*$/, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
  const segments = path.split("/");
  if (segments.length < 2) return null;
  if (segments.some((segment) => !/^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(segment))) return null;
  if (segments.some((segment) => segment === "." || segment === ".." || segment === "-")) {
    return null;
  }
  return segments.join("/");
}

function toRepository(host: string, rawPath: string): GitLabRepository | null {
  const normalizedHost = normalizeGitLabHost(host);
  if (!isGitLabHost(normalizedHost)) return null;
  const path = normalizeProjectPath(rawPath);
  return path ? { host: normalizedHost, path } : null;
}

/** Parse https, `git@host:path` and `ssh://` GitLab remotes. Credentials and ssh ports are dropped. */
export function parseGitLabRemoteUrl(url: string | null | undefined): GitLabRepository | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;

  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)([^\s]+)$/.exec(trimmed);
  if (scpLike && !/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    return toRepository(scpLike[1] ?? "", scpLike[2] ?? "");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!["https:", "http:", "ssh:", "git+ssh:"].includes(parsed.protocol)) return null;
  const host =
    parsed.protocol === "ssh:" || parsed.protocol === "git+ssh:" ? parsed.hostname : parsed.host;
  return toRepository(host, decodeURIComponent(parsed.pathname));
}

export function gitLabRepositoryKey(repository: GitLabRepository): string {
  return `${repository.host}/${repository.path}`;
}

/** Inverse of {@link gitLabRepositoryKey}. Returns null for GitHub `owner/repo` keys. */
export function parseGitLabRepositoryKey(key: string | null | undefined): GitLabRepository | null {
  const trimmed = key?.trim() ?? "";
  const separator = trimmed.indexOf("/");
  if (separator <= 0) return null;
  return toRepository(trimmed.slice(0, separator), trimmed.slice(separator + 1));
}

/** Parse `https://host/group/project/-/merge_requests/<iid>` web URLs. */
export function parseGitLabMergeRequestUrl(
  url: string | null | undefined,
): GitLabMergeRequestReference | null {
  let parsed: URL;
  try {
    parsed = new URL(url?.trim() ?? "");
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  const match = /^\/([^/]+(?:\/[^/]+)+)\/-\/merge_requests\/(\d+)(?:\/|$)/.exec(parsed.pathname);
  const number = Number(match?.[2]);
  if (!match || !Number.isSafeInteger(number) || number <= 0) return null;
  const repository = toRepository(parsed.host, decodeURIComponent(match[1] ?? ""));
  return repository ? { ...repository, number } : null;
}
