// Incremental scan of Claude Code / Codex transcripts for live CLI sessions running outside
// Synara (#101). Reads only the tail of recently written files and keeps only the kind and
// time of the last event plus the cwd basename (D1). No transcript text, path or prompt
// leaves this module; the session id is the sha256 of the path. Cursor is out of scope (D8).

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import nodePath from "node:path";

import type { ExternalCliSession } from "@synara/contracts";

import { mapWithConcurrency } from "../../providerUsageSnapshot";
import { listJsonlFiles, type TranscriptRoot } from "../../transcriptUsage";
import type { ProviderRuntimeBinding } from "../Services/ProviderSessionDirectory";
import { classifyLiveSession, LIVE_WINDOW_MS, type LiveSessionEventKind } from "./classify";

/** Bytes read from the end of a transcript. Older lines are not needed for the last event. */
export const TAIL_BYTES = 64 * 1024;
const STAT_CONCURRENCY = 32;

interface LastEvent {
  readonly kind: LiveSessionEventKind;
  readonly at: number;
}

interface CachedTail {
  readonly size: number;
  readonly mtimeMs: number;
  readonly lastEvent: LastEvent | null;
  readonly projectLabel: string | undefined;
}

export interface ExternalCliSessionScanInput {
  readonly now: number;
  /** Provider session ids Synara itself owns; their transcripts are excluded. */
  readonly ownedSessionIds: ReadonlySet<string>;
}

export interface ExternalCliSessionSource {
  readonly provider: "claude" | "codex";
  /** Claude session id or Codex thread id, taken from the transcript file name. */
  readonly nativeId: string;
}

export interface ExternalCliSessionScanner {
  readonly scan: (input: ExternalCliSessionScanInput) => Promise<ReadonlyArray<ExternalCliSession>>;
  /** The provider and native session id behind an id the last scan returned. */
  readonly resolve: (id: string) => ExternalCliSessionSource | undefined;
}

/** Provider session ids in Synara's own resume cursors (Claude `resume`/`sessionId`, Codex `threadId`). */
export function ownedSessionIdsFromBindings(
  bindings: ReadonlyArray<ProviderRuntimeBinding>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const binding of bindings) {
    const cursor = binding.resumeCursor;
    if (!cursor || typeof cursor !== "object") continue;
    for (const key of ["resume", "sessionId", "threadId"] as const) {
      const value = (cursor as Record<string, unknown>)[key];
      if (typeof value === "string" && value.length > 0) ids.add(value);
    }
  }
  return ids;
}

/** Claude names files `<sessionId>.jsonl`; Codex names them `rollout-<time>-<threadId>.jsonl`. */
function isOwned(path: string, owned: ReadonlySet<string>): boolean {
  const stem = nodePath.basename(path, ".jsonl");
  if (owned.has(stem)) return true;
  for (const id of owned) if (stem.endsWith(`-${id}`)) return true;
  return false;
}

/** Claude: `<sessionId>.jsonl`. Codex: `rollout-<time>-<threadId>.jsonl`, threadId a UUID. */
export function nativeSessionId(provider: "claude" | "codex", path: string): string | undefined {
  const stem = nodePath.basename(path, ".jsonl");
  if (provider === "claude") return stem || undefined;
  return /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.exec(stem)?.[0];
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function claudeKind(line: Record<string, unknown>): LiveSessionEventKind | null {
  const message = asRecord(line.message);
  const content = Array.isArray(message?.content) ? message.content : [];
  const blockTypes = content.map((block) => asRecord(block)?.type);
  if (line.type === "assistant") {
    if (blockTypes.includes("tool_use")) return "tool-pending";
    if (message?.stop_reason === "end_turn") return "turn-complete";
    return "thinking";
  }
  if (line.type === "user" || line.type === "system") return "other";
  return null; // summaries, snapshots and other bookkeeping lines carry no activity
}

function codexKind(line: Record<string, unknown>): LiveSessionEventKind | null {
  const payloadType = asRecord(line.payload)?.type;
  if (line.type === "response_item") {
    if (
      payloadType === "function_call" ||
      payloadType === "custom_tool_call" ||
      payloadType === "local_shell_call"
    ) {
      return "tool-pending";
    }
    if (payloadType === "reasoning" || payloadType === "message") return "thinking";
    return "other";
  }
  if (line.type === "event_msg") {
    if (payloadType === "task_complete" || payloadType === "turn_aborted") return "turn-complete";
    // Token counts follow every response, so they would hide a pending tool call.
    if (payloadType === "token_count") return null;
    if (payloadType === "agent_message" || payloadType === "agent_reasoning") return "thinking";
    return "other";
  }
  if (line.type === "turn_context") return "other";
  return null;
}

function cwdLabel(line: Record<string, unknown>): string | undefined {
  const cwd = line.cwd ?? asRecord(line.payload)?.cwd;
  if (typeof cwd !== "string") return undefined;
  // Either separator: the transcript may come from another platform.
  const label = cwd.split(/[/\\]/).findLast((part) => part.length > 0);
  return label && label.length <= 255 ? label : undefined;
}

/** The newest recognised event and cwd basename in `text`. Truncated or invalid lines are skipped. */
export function lastEventOfTail(
  provider: "claude" | "codex",
  text: string,
): { lastEvent: LastEvent | null; projectLabel: string | undefined } {
  const lines = text.split("\n");
  let lastEvent: LastEvent | null = null;
  let projectLabel: string | undefined;
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lastEvent && projectLabel) break;
    const raw = lines[index]!.trim();
    if (raw.length === 0) continue;
    let line: Record<string, unknown> | null;
    try {
      line = asRecord(JSON.parse(raw));
    } catch {
      continue;
    }
    if (!line) continue;
    projectLabel ??= cwdLabel(line);
    if (lastEvent) continue;
    const at = typeof line.timestamp === "string" ? Date.parse(line.timestamp) : Number.NaN;
    if (!Number.isFinite(at)) continue;
    const kind = provider === "claude" ? claudeKind(line) : codexKind(line);
    if (kind) lastEvent = { kind, at };
  }
  return { lastEvent, projectLabel };
}

async function readTail(path: string, size: number): Promise<string | null> {
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(path, "r");
    const start = Math.max(0, size - TAIL_BYTES);
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    // A tail starting mid-file begins with part of a line; drop it.
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function makeExternalCliSessionScanner(
  roots: ReadonlyArray<TranscriptRoot>,
): ExternalCliSessionScanner {
  const cache = new Map<string, CachedTail>();
  let sources = new Map<string, ExternalCliSessionSource>();

  const scan = async ({ now, ownedSessionIds }: ExternalCliSessionScanInput) => {
    const paths: Array<{ provider: "claude" | "codex"; path: string }> = [];
    for (const root of roots) {
      const provider = root.provider === "codex" ? "codex" : "claude";
      for (const path of (await listJsonlFiles(root.path)) ?? []) {
        // Claude subagent transcripts belong to their parent session.
        if (path.split(nodePath.sep).includes("subagents")) continue;
        if (isOwned(path, ownedSessionIds)) continue;
        paths.push({ provider, path });
      }
    }
    const inWindow = new Set<string>();
    const nextSources = new Map<string, ExternalCliSessionSource>();
    // ponytail: stats every transcript each scan; watch the roots if that gets slow.
    const sessions = await mapWithConcurrency(paths, STAT_CONCURRENCY, async (entry) => {
      const stats = await fs.stat(entry.path).catch(() => null);
      if (!stats || now - stats.mtimeMs > LIVE_WINDOW_MS) return null;
      let cached = cache.get(entry.path);
      if (!cached || cached.size !== stats.size || cached.mtimeMs !== stats.mtimeMs) {
        const text = await readTail(entry.path, stats.size);
        if (text === null) return null;
        cached = {
          size: stats.size,
          mtimeMs: stats.mtimeMs,
          ...lastEventOfTail(entry.provider, text),
        };
        cache.set(entry.path, cached);
      }
      inWindow.add(entry.path);
      if (!cached.lastEvent) return null;
      const state = classifyLiveSession({
        lastEventKind: cached.lastEvent.kind,
        lastEventAt: cached.lastEvent.at,
        now,
      });
      if (!state) return null;
      const startedAtMs = stats.birthtimeMs > 0 ? stats.birthtimeMs : stats.mtimeMs;
      const id = createHash("sha256").update(entry.path).digest("hex");
      const nativeId = nativeSessionId(entry.provider, entry.path);
      if (nativeId) nextSources.set(id, { provider: entry.provider, nativeId });
      return {
        id,
        provider: entry.provider,
        state,
        lastWriteAt: new Date(stats.mtimeMs).toISOString(),
        startedAt: new Date(startedAtMs).toISOString(),
        ...(cached.projectLabel ? { projectLabel: cached.projectLabel } : {}),
      } satisfies ExternalCliSession;
    });
    // Forget files that vanished, became Synara's or left the live window.
    for (const path of cache.keys()) if (!inWindow.has(path)) cache.delete(path);
    sources = nextSources;
    return sessions.filter((session) => session !== null);
  };

  return { scan, resolve: (id) => sources.get(id) };
}
