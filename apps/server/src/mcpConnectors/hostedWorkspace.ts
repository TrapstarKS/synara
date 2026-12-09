import {
  HOSTED_BOTS_MAX_ITEMS,
  HOSTED_BOTS_MAX_MESSAGE_LENGTH,
  HOSTED_BOTS_MAX_TEXT_LENGTH,
  HOSTED_BOTS_MAX_WIKI_PAGE_LENGTH,
  type HostedBotsConversationPage,
  type HostedBotsMessage,
  type HostedBotsOverview,
  type HostedBotsTask,
  type HostedBotsTaskStatus,
  type HostedBotsWikiEntry,
  type HostedBotsWikiList,
  type HostedBotsWikiPage,
  type HostedWorkspaceOverview,
} from "@synara/contracts";
import type { McpConnectorProxyResult } from "./proxy";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
// Control and bidi-override characters are dropped from untrusted display text.
// oxlint-disable-next-line no-control-regex
const UNSAFE_TEXT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/gu;
const text = (value: unknown, fallback = "", max = HOSTED_BOTS_MAX_TEXT_LENGTH) =>
  typeof value === "string" ? value.replace(UNSAFE_TEXT, "").slice(0, max) : fallback;
const id = (value: unknown) =>
  typeof value === "string" && /^[\w-]{1,128}$/.test(value) ? value : null;

export function hostedWorkspaceToolData(
  response: McpConnectorProxyResult,
): Record<string, unknown> {
  if (response.status !== 200 || response.body.kind !== "json")
    throw new Error("Workspace did not answer the request.");
  const envelope = record(response.body.value);
  const result = record(envelope.result);
  if (envelope.error || result.isError)
    throw new Error("Workspace access is unavailable. Reconnect it in Settings.");
  if (result.structuredContent) return record(result.structuredContent);
  for (const block of Array.isArray(result.content) ? result.content : []) {
    const value = record(block);
    if (value.type !== "text" || typeof value.text !== "string" || value.text.length > 256_000)
      continue;
    try {
      return record(JSON.parse(value.text));
    } catch {
      /* Only structured JSON is read. */
    }
  }
  throw new Error("Workspace returned an unsupported response.");
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MESSAGE_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

/**
 * Resolves a workspace link against the connector origin and keeps it only when
 * it stays on that origin over https (http only on loopback), without
 * credentials, query values other than a message id, or fragment.
 */
export function sameOriginHostedLink(origin: string, value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0 || value.length > 4096) return null;
  try {
    const url = new URL(value, origin);
    if (url.origin !== origin || url.username || url.password) return null;
    if (
      url.protocol !== "https:" &&
      !(url.protocol === "http:" && LOOPBACK_HOSTS.has(url.hostname))
    )
      return null;
    const messageId = url.searchParams.get("m");
    url.search = "";
    url.hash = "";
    if (messageId && MESSAGE_ID.test(messageId)) url.searchParams.set("m", messageId);
    return url.href;
  } catch {
    return null;
  }
}

const TASK_STATUSES = new Set<HostedBotsTaskStatus>([
  "waiting_approval",
  "waiting_input",
  "done",
  "failed",
  "canceled",
  "still_running",
  "no_run",
]);

/**
 * Maps an agentes.chat task/run status (`list_recent_tasks`, `wait_for_reply`)
 * onto the closed Bots enum. Raw run states `queued`/`running` mean
 * `still_running`; anything else is `unknown`.
 */
export function normalizeHostedTaskStatus(raw: unknown): HostedBotsTaskStatus {
  if (typeof raw !== "string") return "unknown";
  const value = raw.trim().toLowerCase();
  if (value === "queued" || value === "running") return "still_running";
  if (value === "cancelled") return "canceled";
  return TASK_STATUSES.has(value as HostedBotsTaskStatus)
    ? (value as HostedBotsTaskStatus)
    : "unknown";
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?$/;
const timestamp = (value: unknown): string | null =>
  typeof value === "string" && value.length <= 64 && TIMESTAMP.test(value) ? value : null;

const rows = (value: unknown, key: string) => {
  const list = record(value)[key];
  return Array.isArray(list) ? list.slice(0, HOSTED_BOTS_MAX_ITEMS).map(record) : [];
};

/**
 * Working runs and sent tasks name the same work with different ids (`run_id`
 * vs `task_id`), but both link to the same message. Keeps the first occurrence
 * by id or by message link, so working entries listed first win.
 */
function dedupeTasks<T extends { id: string; url: string | null }>(tasks: readonly T[]): T[] {
  const seen = new Set<string>();
  return tasks.filter((task) => {
    const keys = [`id:${task.id}`];
    if (task.url?.includes("?m=")) keys.push(`url:${task.url}`);
    if (keys.some((key) => seen.has(key))) return false;
    for (const key of keys) seen.add(key);
    return true;
  });
}

const projectAgents = (value: unknown) =>
  rows(value, "agents").flatMap((row) => {
    const key = id(row.id);
    return key
      ? [
          {
            id: key,
            name: text(row.name, key),
            handle: text(row.handle),
            role: text(row.role),
            canMessage: row.can_message === true,
          },
        ]
      : [];
  });

const projectChannels = (origin: string, value: unknown) =>
  rows(value, "channels").flatMap((row) => {
    const key = id(row.id);
    return key
      ? [
          {
            id: key,
            name: text(row.name, key),
            member: row.is_member === true,
            url: sameOriginHostedLink(origin, row.url),
          },
        ]
      : [];
  });

export function projectHostedWorkspaceOverview(
  origin: string,
  data: { agents: unknown; channels: unknown; tasks: unknown },
): HostedWorkspaceOverview {
  return {
    agents: projectAgents(data.agents),
    channels: projectChannels(origin, data.channels),
    tasks: dedupeTasks(
      rows(data.tasks, "tasks").flatMap((row) => {
        const key = id(row.task_id ?? row.run_id);
        return key
          ? [
              {
                id: key,
                agentName: text(record(row.agent).name),
                status: text(row.status),
                url: sameOriginHostedLink(origin, row.message_url ?? row.url),
                createdAt: text(row.sent_at ?? row.started_at),
              },
            ]
          : [];
      }),
    ),
  };
}

const projectBotsTask = (origin: string, row: Record<string, unknown>): HostedBotsTask[] => {
  const key = id(row.task_id ?? row.run_id);
  if (!key) return [];
  const agent = record(row.agent);
  return [
    {
      id: key,
      agentId: id(agent.id),
      agentName: text(agent.name),
      title: text(row.label ?? record(row.channel).name),
      status: normalizeHostedTaskStatus(row.status),
      url: sameOriginHostedLink(origin, row.message_url ?? row.url),
      createdAt: timestamp(row.sent_at ?? row.started_at),
      updatedAt: timestamp(row.finished_at),
    },
  ];
};

/**
 * Native Bots read model (BOT-50) for one hosted workspace. Every text is
 * untrusted remote content: bounded, stripped of control characters, links kept
 * only on the connector origin, statuses closed, lists capped at 50 and tasks
 * listed in both `working` and `recent` merged once (working first).
 */
export function projectHostedBotsOverview(
  origin: string,
  data: { agents: unknown; channels: unknown; working: unknown; recent: unknown },
): HostedBotsOverview {
  const tasks = [...rows(data.working, "tasks"), ...rows(data.recent, "tasks")].flatMap((row) =>
    projectBotsTask(origin, row),
  );
  return {
    untrusted: true,
    agents: projectAgents(data.agents),
    channels: projectChannels(origin, data.channels),
    tasks: dedupeTasks(tasks).slice(0, HOSTED_BOTS_MAX_ITEMS),
  };
}

const AUTHOR_KINDS: Record<string, HostedBotsMessage["authorKind"]> = {
  person: "human",
  human: "human",
  agent: "agent",
  system: "system",
};

/**
 * One `read_conversation` page (BOT-50 read model). agentes.chat lists messages
 * oldest first; a full page means older messages may exist, so `nextBefore` is
 * the oldest message id, passed back as `before` to page further.
 */
export function projectHostedConversationPage(
  conversationId: string,
  data: unknown,
  requested: number,
): HostedBotsConversationPage {
  const listed = record(data).messages;
  const all = Array.isArray(listed) ? listed : [];
  const messages = all.slice(-HOSTED_BOTS_MAX_ITEMS).flatMap((value): HostedBotsMessage[] => {
    const row = record(value);
    const key = id(row.id);
    if (!key) return [];
    const author = record(row.author);
    return [
      {
        id: key,
        authorName: text(author.name),
        authorKind:
          (typeof author.kind === "string" ? AUTHOR_KINDS[author.kind] : undefined) ?? "unknown",
        text: text(row.untrusted_text ?? row.text, "", HOSTED_BOTS_MAX_MESSAGE_LENGTH),
        createdAt: timestamp(row.sent_at ?? row.created_at),
        untrusted: true,
      },
    ];
  });
  return {
    untrusted: true,
    conversationId,
    messages,
    nextBefore: all.length >= requested ? (messages[0]?.id ?? null) : null,
  };
}

const projectWikiEntry = (origin: string, row: Record<string, unknown>): HostedBotsWikiEntry[] => {
  const key = id(row.id);
  return key
    ? [
        {
          id: key,
          title: text(row.title, key),
          updatedAt: timestamp(row.updated_at),
          url: sameOriginHostedLink(origin, row.url),
        },
      ]
    : [];
};

/** `list_wiki_pages` (BOT-50 read model): titles and links only, capped at 50. */
export function projectHostedWikiList(origin: string, data: unknown): HostedBotsWikiList {
  return {
    untrusted: true,
    pages: rows(data, "pages").flatMap((row) => projectWikiEntry(origin, row)),
  };
}

/** `read_wiki_page` (BOT-50 read model). The Markdown body stays untrusted plain text. */
export function projectHostedWikiPage(origin: string, data: unknown): HostedBotsWikiPage | null {
  const row = record(data);
  const [entry] = projectWikiEntry(origin, row);
  if (!entry) return null;
  const body = record(row.body).untrusted_text ?? row.body;
  return {
    untrusted: true,
    ...entry,
    body: text(body, "", HOSTED_BOTS_MAX_WIKI_PAGE_LENGTH),
  };
}
