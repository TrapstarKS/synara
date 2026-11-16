import * as FS from "node:fs";
import * as Path from "node:path";
import type { WebContents } from "electron";
import { normalizeHostedWorkspaceUrl } from "@synara/shared/hostedWorkspace";

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_SEEN = 500;
const POLL_MS = 5_000;
const DIRECTORY_TTL_MS = 5 * 60_000;
const BOT_KINDS = new Set([
  "agent_reply",
  "agent_question",
  "approval",
  "run_failed",
  "mission_finished",
  "mission_stopped",
  "routine_finished",
  "routine_failed",
  "routine_paused",
  "routine_stalled",
  "routine_waiting_plan",
]);

interface Target {
  origin: string;
  orgId: string;
}
export interface HostedWorkspaceNoticeMetadata {
  agentName?: string;
  label?: string;
  preview?: string;
  title?: string;
}
interface Notice extends HostedWorkspaceNoticeMetadata {
  id: string;
  kind: string;
  key: string;
  updatedAt: number;
  channelId?: string;
  dmId?: string;
  threadId?: string;
  messageId?: string;
  agentId?: string;
}
interface State {
  version: 1;
  enabled: boolean;
  target: Target | null;
  initialized: boolean;
  latestAt: number;
  seen: string[];
}

export function hostedWorkspaceTarget(raw: string): Target | null {
  const normalized = normalizeHostedWorkspaceUrl(raw);
  if (!normalized) return null;
  const url = new URL(normalized);
  const orgId = /^\/org\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
  return orgId && ID.test(orgId) ? { origin: url.origin, orgId } : null;
}

export class PendingHostedWorkspaceNavigation {
  private pending: string | null = null;

  set(url: string): void {
    this.pending = normalizeHostedWorkspaceUrl(url);
  }

  get(): string | null {
    return this.pending;
  }

  acknowledge(url: string): void {
    if (this.pending === url) this.pending = null;
  }
}

function plainNoticeText(raw: unknown, limit: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const text = raw
    .slice(0, 4_096)
    .replace(/&(?:amp|lt|gt|quot|apos|#39);/g, (entity) => {
      const decoded: Record<string, string> = {
        "&amp;": "&",
        "&lt;": "<",
        "&gt;": ">",
        "&quot;": '"',
        "&apos;": "'",
        "&#39;": "'",
      };
      return decoded[entity] ?? "";
    })
    .replace(/<[^>]*>/g, "")
    .replace(/^\s*```[^\n]*$/gm, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s*(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, "")
    .replace(/[`*_~]/g, "")
    .replace(/[\p{Cc}\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) return undefined;
  return text.length > limit
    ? `${text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/u, "")}…`
    : text;
}

/** Uses only validated identifiers, never a URL supplied by a notification. */
export function hostedNoticeUrl(target: Target, notice: Notice): string {
  let route: string | null = null;
  if (
    ["agent_reply", "agent_question", "dm", "mission_finished", "routine_finished"].includes(
      notice.kind,
    )
  ) {
    if (notice.threadId) route = `/threads/${notice.threadId}`;
    else if (!["mission_finished", "routine_finished"].includes(notice.kind)) {
      if (notice.dmId && notice.agentId) route = `/dm/agent/${notice.agentId}`;
      else if (notice.channelId) route = `/c/${notice.channelId}`;
      else if (notice.agentId) route = `/dm/agent/${notice.agentId}`;
    }
  }
  const url = new URL(`/org/${target.orgId}${route ?? "/notifications"}`, target.origin);
  if (route && notice.messageId) url.searchParams.set("m", notice.messageId);
  if (!route) url.searchParams.set("open", notice.id);
  return url.href;
}

export function parseHostedNotices(raw: unknown): { notices: Notice[]; cursor: string | null } {
  if (!raw || typeof raw !== "object" || !("items" in raw) || !Array.isArray(raw.items)) {
    throw new Error("Invalid hosted notifications");
  }
  const notices: Notice[] = [];
  for (const item of raw.items.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const { id, kind, source, latest, actors, readAt, doneAt, snoozedUntil, updatedAt } = item;
    if (
      typeof id !== "string" ||
      !ID.test(id) ||
      typeof kind !== "string" ||
      typeof updatedAt !== "string"
    )
      continue;
    const timestamp = Date.parse(updatedAt);
    if (!Number.isFinite(timestamp)) continue;
    if (readAt || doneAt || (snoozedUntil && Date.parse(snoozedUntil) > Date.now())) continue;
    const agent = Array.isArray(actors)
      ? actors.find(
          (actor) => actor?.type === "agent" && typeof actor.id === "string" && ID.test(actor.id),
        )
      : null;
    if (!BOT_KINDS.has(kind) && !(kind === "dm" && agent)) continue;
    const field = (name: string) =>
      source &&
      typeof source === "object" &&
      typeof source[name] === "string" &&
      ID.test(source[name])
        ? (source[name] as string)
        : undefined;
    const messageId = field("messageId");
    const channelId = field("channelId");
    const dmId = field("dmId");
    const threadId = field("threadId");
    const label = plainNoticeText(source?.label, 120);
    const title = plainNoticeText(latest?.title, 120);
    const preview = plainNoticeText(latest?.text, 280);
    notices.push({
      id,
      kind,
      key: `${id}:${messageId ?? updatedAt}`,
      updatedAt: timestamp,
      ...(channelId ? { channelId } : {}),
      ...(dmId ? { dmId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(messageId ? { messageId } : {}),
      ...(agent ? { agentId: agent.id } : field("agentId") ? { agentId: field("agentId") } : {}),
      ...(label ? { label } : {}),
      ...(title ? { title } : {}),
      ...(preview ? { preview } : {}),
    });
  }
  const cursor =
    "nextCursor" in raw && typeof raw.nextCursor === "string" && raw.nextCursor.length <= 400
      ? raw.nextCursor
      : null;
  return { notices, cursor };
}

export function isHostedNoticeVisible(raw: string, target: Target, notice: Notice): boolean {
  const active = hostedWorkspaceTarget(raw);
  if (!active || active.origin !== target.origin || active.orgId !== target.orgId) return false;
  const url = new URL(raw);
  const route = url.pathname.slice(`/org/${target.orgId}`.length);
  if (notice.threadId) return route === `/threads/${notice.threadId}`;
  if (notice.agentId && route === `/dm/agent/${notice.agentId}`) return true;
  if (notice.dmId && route === `/dm/${notice.dmId}`) return true;
  if (!notice.channelId) return false;
  return route === `/c/${notice.channelId}`;
}

function readState(file: string): State {
  const empty: State = {
    version: 1,
    enabled: false,
    target: null,
    initialized: false,
    latestAt: 0,
    seen: [],
  };
  try {
    const stat = FS.statSync(file);
    if (stat.size > 128 * 1024) return empty;
    const raw = JSON.parse(FS.readFileSync(file, "utf8"));
    if (raw.version !== 1) return empty;
    const target =
      raw.target && hostedWorkspaceTarget(`${raw.target.origin}/org/${raw.target.orgId}`);
    return {
      ...empty,
      enabled: raw.enabled === true,
      target,
      initialized: Boolean(target && raw.initialized === true),
      latestAt:
        typeof raw.latestAt === "number" && Number.isFinite(raw.latestAt) ? raw.latestAt : 0,
      seen: Array.isArray(raw.seen)
        ? raw.seen
            .filter((key: unknown) => typeof key === "string" && key.length <= 200)
            .slice(-MAX_SEEN)
        : [],
    };
  } catch {
    return empty;
  }
}

/** Polls the workspace's notification metadata with its own browser cookies, never provider credentials. */
export class HostedWorkspaceNotifications {
  private state: State;
  private guest: WebContents | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private disposed = false;
  private polling = false;
  private directory: { target: string; fetchedAt: number; names: Map<string, string> } | null =
    null;

  constructor(
    private readonly options: {
      file: string;
      fetch: (url: string, init: RequestInit) => Promise<Response>;
      foreground: () => boolean;
      show: (url: string, id: string, metadata: HostedWorkspaceNoticeMetadata) => void;
    },
  ) {
    this.state = readState(options.file);
    this.schedule(0);
  }

  private save(): void {
    const temporary = `${this.options.file}.${process.pid}.tmp`;
    try {
      FS.mkdirSync(Path.dirname(this.options.file), { recursive: true });
      FS.writeFileSync(temporary, `${JSON.stringify(this.state)}\n`, { mode: 0o600 });
      FS.renameSync(temporary, this.options.file);
    } catch {
      // An unwritable profile must not interrupt the workspace or emit rejected timer promises.
    } finally {
      try {
        FS.rmSync(temporary, { force: true });
      } catch {
        /* The profile is unavailable. */
      }
    }
  }

  setEnabled(enabled: boolean): void {
    if (this.state.enabled === enabled) return;
    this.state.enabled = enabled;
    this.generation++;
    this.save();
    this.schedule(0);
  }

  attachGuest(guest: WebContents): void {
    this.guest = guest;
    const observe = () => {
      if (guest.isDestroyed()) return;
      const target = hostedWorkspaceTarget(guest.getURL());
      if (!target) return;
      if (target.origin !== this.state.target?.origin || target.orgId !== this.state.target.orgId) {
        this.state = { ...this.state, target, initialized: false, latestAt: 0, seen: [] };
        this.generation++;
        this.save();
        this.schedule(0);
      }
    };
    guest.on("did-navigate", observe);
    guest.on("did-navigate-in-page", observe);
    guest.once("destroyed", () => {
      if (this.guest === guest) this.guest = null;
    });
    observe();
  }

  private schedule(delay = POLL_MS): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.disposed || !this.state.enabled || !this.state.target) return;
    this.timer = setTimeout(() => {
      void this.poll();
    }, delay);
    this.timer.unref();
  }

  private async fetchJson(url: string, timeout = 8_000, resetOnAuth = true): Promise<unknown> {
    const response = await this.options.fetch(url, {
      credentials: "include",
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      if (resetOnAuth && (response.status === 401 || response.status === 403)) {
        this.state.initialized = false;
        this.state.latestAt = 0;
        this.state.seen = [];
        this.save();
      }
      throw new Error("Hosted workspace request failed");
    }
    if (!response.body) throw new Error("Empty hosted workspace response");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let body = "";
    let bytes = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 1024 * 1024) {
          await reader.cancel();
          throw new Error("Hosted workspace response is too large");
        }
        body += decoder.decode(chunk.value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }
    return JSON.parse(body);
  }

  private async agentNames(target: Target): Promise<Map<string, string>> {
    const key = `${target.origin}/org/${target.orgId}`;
    if (this.directory?.target === key && Date.now() - this.directory.fetchedAt < DIRECTORY_TTL_MS)
      return this.directory.names;
    const directory = { target: key, fetchedAt: Date.now(), names: new Map<string, string>() };
    this.directory = directory;
    try {
      const raw = await this.fetchJson(
        `${target.origin}/api/app/organizations/${target.orgId}/agents`,
        3_000,
        false,
      );
      if (raw && typeof raw === "object" && "agents" in raw && Array.isArray(raw.agents)) {
        for (const agent of raw.agents.slice(0, 500)) {
          if (
            !agent ||
            typeof agent !== "object" ||
            typeof agent.id !== "string" ||
            !ID.test(agent.id)
          )
            continue;
          const name = plainNoticeText(agent.name, 120);
          if (name) directory.names.set(agent.id, name);
        }
      }
    } catch {
      // Names are optional: a failed directory lookup must not hide a new notification.
    }
    return directory.names;
  }

  async poll(): Promise<void> {
    const target = this.state.target;
    if (!target || !this.state.enabled || this.disposed) return;
    if (this.polling) {
      this.schedule();
      return;
    }
    this.polling = true;
    const generation = this.generation;
    try {
      const notices: Notice[] = [];
      let cursor: string | null = null;
      for (let page = 0; page < 5; page++) {
        const url = new URL(`/api/app/organizations/${target.orgId}/notifications`, target.origin);
        url.searchParams.set("filter", "unread");
        url.searchParams.set("limit", "100");
        if (cursor) url.searchParams.set("cursor", cursor);
        const parsed = parseHostedNotices(await this.fetchJson(url.href));
        notices.push(...parsed.notices);
        cursor = parsed.cursor;
        if (!cursor) break;
      }
      if (generation !== this.generation || this.disposed) return;
      const seen = new Set(this.state.seen);
      const active = this.guest && !this.guest.isDestroyed() && this.guest.getURL();
      const pending: Notice[] = [];
      for (const notice of notices.toReversed()) {
        if (seen.has(notice.key) || notice.updatedAt < this.state.latestAt) continue;
        seen.add(notice.key);
        if (
          !this.state.initialized ||
          (active && this.options.foreground() && isHostedNoticeVisible(active, target, notice))
        )
          continue;
        pending.push(notice);
      }
      const names = pending.some((notice) => notice.agentId)
        ? await this.agentNames(target)
        : new Map<string, string>();
      if (generation !== this.generation || this.disposed) return;
      for (const notice of pending) {
        const current = this.guest && !this.guest.isDestroyed() && this.guest.getURL();
        if (current && this.options.foreground() && isHostedNoticeVisible(current, target, notice))
          continue;
        const { label, preview, title } = notice;
        const agentName = notice.agentId ? names.get(notice.agentId) : undefined;
        this.options.show(
          hostedNoticeUrl(target, notice),
          `hosted:${target.origin}:${target.orgId}:${notice.key}`,
          {
            ...(agentName ? { agentName } : {}),
            ...(label ? { label } : {}),
            ...(preview ? { preview } : {}),
            ...(title ? { title } : {}),
          },
        );
      }
      this.state.initialized = true;
      this.state.latestAt = Math.max(
        this.state.latestAt,
        ...notices.map((notice) => notice.updatedAt),
      );
      this.state.seen = [...seen].slice(-MAX_SEEN);
      this.save();
    } catch {
      // Offline, signed out or unavailable: retry without logging private response bodies.
    } finally {
      this.polling = false;
      this.schedule();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.generation++;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}
