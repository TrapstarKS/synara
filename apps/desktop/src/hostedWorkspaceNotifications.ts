import * as FS from "node:fs";
import * as Path from "node:path";
import type { WebContents } from "electron";
import { normalizeHostedWorkspaceUrl } from "@synara/shared/hostedWorkspace";

const ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const MAX_SEEN = 500;
const POLL_MS = 10_000;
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
interface Notice {
  id: string;
  kind: string;
  key: string;
  updatedAt: number;
  channelId?: string;
  threadId?: string;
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

export function parseHostedNotices(raw: unknown): { notices: Notice[]; cursor: string | null } {
  if (!raw || typeof raw !== "object" || !("items" in raw) || !Array.isArray(raw.items)) {
    throw new Error("Invalid hosted notifications");
  }
  const notices: Notice[] = [];
  for (const item of raw.items.slice(0, 100)) {
    if (!item || typeof item !== "object") continue;
    const { id, kind, source, actors, readAt, doneAt, snoozedUntil, updatedAt } = item;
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
    const channelId = field("channelId") ?? field("dmId");
    const threadId = field("threadId");
    notices.push({
      id,
      kind,
      key: `${id}:${messageId ?? updatedAt}`,
      updatedAt: timestamp,
      ...(channelId ? { channelId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(agent ? { agentId: agent.id } : {}),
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
  if (route === "/notifications") return true;
  if (notice.threadId) return route === `/threads/${notice.threadId}`;
  if (notice.agentId && route === `/dm/agent/${notice.agentId}`) return true;
  if (!notice.channelId) return false;
  if (route === `/dm/${notice.channelId}`) return true;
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

  constructor(
    private readonly options: {
      file: string;
      fetch: (url: string, init: RequestInit) => Promise<Response>;
      foreground: () => boolean;
      show: (url: string, id: string) => void;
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
        const response = await this.options.fetch(url.href, {
          credentials: "include",
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) {
          if (response.status === 401 || response.status === 403) {
            this.state.initialized = false;
            this.state.latestAt = 0;
            this.state.seen = [];
            this.save();
          }
          return;
        }
        if (!response.body) return;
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
              return;
            }
            body += decoder.decode(chunk.value, { stream: true });
          }
          body += decoder.decode();
        } finally {
          reader.releaseLock();
        }
        const parsed = parseHostedNotices(JSON.parse(body));
        notices.push(...parsed.notices);
        cursor = parsed.cursor;
        if (!cursor) break;
      }
      if (generation !== this.generation || this.disposed) return;
      const seen = new Set(this.state.seen);
      const active = this.guest && !this.guest.isDestroyed() && this.guest.getURL();
      for (const notice of notices.toReversed()) {
        if (seen.has(notice.key) || notice.updatedAt < this.state.latestAt) continue;
        seen.add(notice.key);
        if (
          !this.state.initialized ||
          (active && this.options.foreground() && isHostedNoticeVisible(active, target, notice))
        )
          continue;
        const url = `${target.origin}/org/${target.orgId}/notifications?open=${encodeURIComponent(notice.id)}`;
        this.options.show(url, `hosted:${target.origin}:${target.orgId}:${notice.key}`);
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
