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

// Upstream project references (`GitLabProjectRef`). `parseGitLabProjectRemoteUrl` accepts any
// non-GitHub host and leaves the "is it GitLab" decision to the caller, while the fork's
// `parseGitLabRemoteUrl` above only accepts recognised GitLab hosts. Both produce the same
// `host/path` shape, so `gitLabRepositoryKey` and `gitlabRepositoryReference` agree.

export interface GitLabProjectRef {
  /** Lowercased web host. Keeps a port only when an HTTP(S) remote named one; SSH ports are not web ports. */
  readonly host: string;
  /** Namespace path with subgroups and the project, without `.git` (`group/sub/app`). */
  readonly path: string;
}

const HOST_LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const HOST_PATTERN = new RegExp(`^${HOST_LABEL}(?:\\.${HOST_LABEL})+(?::\\d{1,5})?$`);
const PATH_SEGMENT_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);

function normalizeHost(host: string): string | null {
  const normalized = host.trim().toLowerCase();
  return HOST_PATTERN.test(normalized) ? normalized : null;
}

function normalizePath(path: string): string | null {
  const trimmed = path
    .trim()
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
  const segments = trimmed.split("/");
  if (segments.length < 2) return null;
  for (const segment of segments) {
    if (!PATH_SEGMENT_PATTERN.test(segment) || segment.endsWith(".")) return null;
  }
  return segments.join("/");
}

function hostWithoutPort(host: string): string {
  return host.replace(/:\d+$/, "");
}

function projectRef(host: string | null, path: string | null): GitLabProjectRef | null {
  if (!host || !path || GITHUB_HOSTS.has(hostWithoutPort(host))) return null;
  return { host, path };
}

/**
 * Parse a git remote URL that could point at a GitLab project: HTTP(S), `ssh://`, and scp-like
 * `git@host:group/project.git` forms on any host except GitHub. Credentials in the URL are
 * dropped. Whether the host really runs GitLab is decided separately.
 */
export function parseGitLabProjectRemoteUrl(
  url: string | null | undefined,
): GitLabProjectRef | null {
  const trimmed = url?.trim() ?? "";
  if (trimmed.length === 0) return null;

  const scpLike = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)([^\s]+)$/.exec(trimmed);
  if (scpLike) {
    return projectRef(normalizeHost(scpLike[1] ?? ""), normalizePath(scpLike[2] ?? ""));
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  const protocol = parsed.protocol.toLowerCase();
  const isWeb = protocol === "https:" || protocol === "http:";
  const isSsh = protocol === "ssh:" || protocol === "git+ssh:" || protocol === "ssh+git:";
  if (!isWeb && !isSsh) return null;
  if (parsed.search.length > 0 || parsed.hash.length > 0) return null;
  const host = isWeb && parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
  let path: string;
  try {
    path = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  return projectRef(normalizeHost(host), normalizePath(path));
}

/** GitLab.com, or a host named after GitLab (`gitlab.example.com`, `gitlab-ce.corp.net`). */
export function isLikelyGitLabHost(host: string): boolean {
  const labels = hostWithoutPort(host.trim().toLowerCase()).split(".");
  return labels.some((label) => label.startsWith("gitlab"));
}

export function gitlabRepositoryReference(project: GitLabProjectRef): string {
  return `${project.host}/${project.path}`;
}

export function parseGitLabRepositoryReference(
  reference: string | null | undefined,
): GitLabProjectRef | null {
  const trimmed = reference?.trim() ?? "";
  const separator = trimmed.indexOf("/");
  if (separator <= 0) return null;
  return projectRef(
    normalizeHost(trimmed.slice(0, separator)),
    normalizePath(trimmed.slice(separator + 1)),
  );
}

/** True for `host/namespace/project` references; false for GitHub `owner/repo`. */
export function isGitLabRepositoryReference(reference: string | null | undefined): boolean {
  return parseGitLabRepositoryReference(reference) !== null;
}

/** The service a repository reference lives on, for agent prompts that name where its text came from. */
export function repositoryHostingServiceName(
  reference: string | null | undefined,
): "GitHub" | "GitLab" {
  return isGitLabRepositoryReference(reference) ? "GitLab" : "GitHub";
}

export function gitlabProjectWebUrl(project: GitLabProjectRef): string {
  return `https://${project.host}/${project.path}`;
}
