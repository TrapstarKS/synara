import type { HostedWorkspaceOverview } from "@synara/contracts";
import type { McpConnectorProxyResult } from "./proxy";

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
const text = (value: unknown, fallback = "") =>
  typeof value === "string" ? value.slice(0, 512) : fallback;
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

export function projectHostedWorkspaceOverview(
  origin: string,
  data: { agents: unknown; channels: unknown; tasks: unknown },
): HostedWorkspaceOverview {
  const rows = (value: unknown, key: string) => {
    const list = record(value)[key];
    return Array.isArray(list) ? list.slice(0, 50).map(record) : [];
  };
  const link = (value: unknown): string | null => {
    if (typeof value !== "string" || value.length > 4096) return null;
    try {
      const url = new URL(value);
      if (url.origin !== origin || url.username || url.password) return null;
      const messageId = url.searchParams.get("m");
      url.search = "";
      url.hash = "";
      if (messageId && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(messageId))
        url.searchParams.set("m", messageId);
      return url.href;
    } catch {
      return null;
    }
  };
  return {
    agents: rows(data.agents, "agents").flatMap((row) => {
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
    }),
    channels: rows(data.channels, "channels").flatMap((row) => {
      const key = id(row.id);
      return key
        ? [
            {
              id: key,
              name: text(row.name, key),
              member: row.is_member === true,
              url: link(row.url),
            },
          ]
        : [];
    }),
    tasks: rows(data.tasks, "tasks").flatMap((row) => {
      const key = id(row.task_id ?? row.run_id);
      return key
        ? [
            {
              id: key,
              agentName: text(record(row.agent).name),
              status: text(row.status),
              url: link(row.message_url ?? row.url),
              createdAt: text(row.sent_at ?? row.started_at),
            },
          ]
        : [];
    }),
  };
}
