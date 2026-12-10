// FILE: peerAgentRunners.ts
// Purpose: The agent tools a paired computer can serve (PEER_AGENT_TOOLS), built only from the
//          methods a `peer` session may call (packages/shared/src/peerSessionPolicy.ts). Every
//          answer is qualified with the computer's `environmentId`, so a thread is always
//          {environmentId, threadId}, even if two computers ever held the same raw id.
// Layer: agent gateway
//
// Everything the remote returns is untrusted data. It is decoded with the contract schemas or
// reduced to known fields, truncated, and never echoed as an instruction. Remote paths
// (worktrees, workspace roots) stay on that computer: only names and ids cross into the answer.

import { randomUUID } from "node:crypto";

import {
  ClientOrchestrationCommand,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  ORCHESTRATION_WS_METHODS,
  OrchestrationProjectShell,
  OrchestrationThreadDetailSnapshot,
  OrchestrationThreadShell,
  ProviderKind,
  ServerReadThreadDiagnosticsResult,
  WS_METHODS,
  type OrchestrationThread,
  type PEER_AGENT_TOOLS,
} from "@synara/contracts";
import { parseComputerInvocation } from "@synara/shared/computerInvocation";
import { isProviderApiErrorText } from "@synara/shared/providerApiErrorText";
import { Schema } from "effect";
import type WebSocket from "ws";

import {
  projectedLifecycleAgeMs,
  RUNTIME_RECONCILIATION_MAX_TURN_AGE_MS,
} from "../provider/providerRuntimeReconciliation";
import { sanitizeDiagnosticValue } from "./diagnosticSanitizer";
import { peerCall } from "./peerAgentRpc";
import { selectListedThreads } from "./threadListFilter";
import {
  pendingGateStatus,
  summarizeThreadDetail,
  summarizeThreadShell,
  summarizeWaitThreadText,
} from "./threadSummary";
import {
  decodeWaitForThreadsInput,
  readBooleanArg,
  readNumberArg,
  readStringArg,
  readStringArrayArg,
  ToolInputError,
} from "./toolInput";
import { GatewayToolError } from "./toolRuntime";

const MAX_LISTED_PROJECTS = 200;
const MAX_TEXT_CHARS = 8_000;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;
/** `includeDetails` payloads are large; the local tool caps them the same way. */
const MAX_DETAIL_PAGE_LIMIT = 50;
const WAIT_DEFAULT_MS = 30_000;
const WAIT_SUMMARY_BUDGET_MS = 5_000;
const WAIT_POLL_START_MS = 1_000;
const WAIT_POLL_MAX_MS = 3_000;

export interface PeerRunnerContext {
  readonly socket: WebSocket;
  readonly signal: AbortSignal;
  /** The computer's id; qualifies every thread and project in the answer. */
  readonly environmentId: string;
}

export type PeerRunner = (
  args: Record<string, unknown>,
  context: PeerRunnerContext,
) => Promise<Record<string, unknown>>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const call = (context: PeerRunnerContext, tag: string, payload: unknown) =>
  peerCall(context.socket, tag, payload, context.signal);

const decodeShellThread = Schema.decodeUnknownOption(OrchestrationThreadShell);
const decodeShellProject = Schema.decodeUnknownOption(OrchestrationProjectShell);
const decodeDetailSnapshot = Schema.decodeUnknownOption(OrchestrationThreadDetailSnapshot);
const decodeDiagnosticsPage = Schema.decodeUnknownOption(ServerReadThreadDiagnosticsResult);
const encodeCommand = (input: unknown) =>
  Schema.encodeSync(ClientOrchestrationCommand)(
    Schema.decodeUnknownSync(ClientOrchestrationCommand)(input),
  );

/** One option per row: a row from a different version drops instead of failing the whole list. */
function decodeRows<A>(
  raw: unknown,
  decode: (
    row: unknown,
  ) => { readonly _tag: "Some"; readonly value: A } | { readonly _tag: "None" },
) {
  const rows = Array.isArray(raw) ? raw : [];
  const decoded: A[] = [];
  for (const row of rows) {
    const option = decode(row);
    if (option._tag === "Some") decoded.push(option.value);
  }
  return { rows: decoded, skipped: rows.length - decoded.length };
}

async function readShell(context: PeerRunnerContext) {
  const snapshot = await call(context, ORCHESTRATION_WS_METHODS.getShellSnapshot, {});
  const record = isRecord(snapshot) ? snapshot : {};
  const threads = decodeRows(record.threads, decodeShellThread);
  const projects = decodeRows(record.projects, decodeShellProject);
  return {
    threads: threads.rows,
    projects: projects.rows,
    skipped: threads.skipped + projects.skipped,
  };
}

async function readDetail(
  context: PeerRunnerContext,
  threadId: string,
  signal: AbortSignal = context.signal,
): Promise<OrchestrationThread> {
  const snapshot = await peerCall(
    context.socket,
    ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot,
    { threadId },
    signal,
  );
  if (snapshot === null || snapshot === undefined)
    throw new GatewayToolError("thread_not_found", "No such thread on the paired computer.");
  const decoded = decodeDetailSnapshot(snapshot);
  if (decoded._tag === "None")
    throw new GatewayToolError(
      "peer_incompatible",
      "The paired computer answered in a shape this version cannot read. Update both computers.",
    );
  return decoded.value.thread;
}

/** A thread's own paths stay on its computer, and "self" has no meaning across computers. */
const withoutLocalFields = <
  T extends { readonly worktreePath?: unknown; readonly isSelf?: unknown },
>(
  summary: T,
) => {
  const { worktreePath: _worktreePath, isSelf: _isSelf, ...rest } = summary;
  return rest;
};

/** Remote error text may carry keys and paths: run it through the diagnostic redaction. */
const redactedError = (value: string | null) =>
  value === null ? null : String(sanitizeDiagnosticValue(value));

/** A thread summary with the fields that must not cross: remote paths, and unredacted errors. */
const peerThreadSummary = (summary: ReturnType<typeof summarizeThreadDetail>) => ({
  ...withoutLocalFields(summary),
  lastError: redactedError(summary.lastError),
});

const workspaceName = (root: string) => root.split(/[\\/]+/).findLast((part) => part) ?? "";

const refuseComputerInvocation = (text: string) => {
  if (parseComputerInvocation(text))
    throw new GatewayToolError(
      "capability_denied",
      "Computer control is unavailable on a paired computer.",
    );
};

/** Diagnostics pages need a method an older paired computer may still deny. */
async function readDiagnosticsPage(context: PeerRunnerContext, payload: Record<string, unknown>) {
  let raw: unknown;
  try {
    raw = await call(context, WS_METHODS.serverReadThreadDiagnostics, payload);
  } catch (error) {
    if (error instanceof GatewayToolError && error.code === "peer_refused")
      throw new GatewayToolError(
        "peer_diagnostics_unavailable",
        "The paired computer does not allow diagnostics reads from other computers. Update it to the same Synara version.",
        error.details,
      );
    throw error;
  }
  const page = decodeDiagnosticsPage(raw);
  if (page._tag === "None")
    throw new GatewayToolError(
      "peer_incompatible",
      "The paired computer answered in a shape this version cannot read. Update both computers.",
    );
  // The remote already redacted; this is the second pass for a computer that has not.
  return {
    ...page.value,
    events: page.value.events.map((event) => sanitizeDiagnosticValue(event)),
  };
}

function pageLimit(args: Record<string, unknown>, includeDetails: boolean): number {
  const requested = Math.max(
    1,
    Math.min(Math.floor(readNumberArg(args, "limit") ?? DEFAULT_PAGE_LIMIT), MAX_PAGE_LIMIT),
  );
  return includeDetails ? Math.min(requested, MAX_DETAIL_PAGE_LIMIT) : requested;
}

// Activity cursors page by position from the newest row of a fixed ordering, bound to the
// thread and filters that produced them.
interface ActivityCursor {
  readonly threadId: string;
  readonly filters: string;
  readonly beforeCreatedAt: string;
  readonly beforeId: string;
}

const encodeActivityCursor = (cursor: ActivityCursor) =>
  Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url");

function decodeActivityCursor(
  raw: string | undefined,
  expected: Pick<ActivityCursor, "threadId" | "filters">,
): ActivityCursor | null {
  if (raw === undefined) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
    if (
      isRecord(value) &&
      value.threadId === expected.threadId &&
      value.filters === expected.filters &&
      typeof value.beforeCreatedAt === "string" &&
      typeof value.beforeId === "string"
    )
      return value as unknown as ActivityCursor;
  } catch {
    // fall through
  }
  throw new ToolInputError('Argument "cursor" is not valid for this thread and these filters.');
}

type WaitState =
  | "pending"
  | "running"
  | "completed"
  | "interrupted"
  | "error"
  | "idle"
  | "superseded"
  | "waiting-for-approval"
  | "waiting-for-user-input";

/** The pinned run's state from a shell row; the shell has no per-turn history. */
function waitState(
  thread: OrchestrationThreadShell,
  pinnedRunId: string | null,
): { readonly runId: string | null; readonly state: WaitState } {
  const turn = thread.latestTurn;
  const runId = turn?.turnId ?? null;
  if (pinnedRunId !== null && pinnedRunId !== runId)
    return { runId: pinnedRunId, state: "superseded" };
  const gate = pendingGateStatus(thread);
  if (gate !== null) return { runId, state: gate };
  const sessionStatus = thread.session?.status;
  if (turn?.state === "running" || sessionStatus === "running" || sessionStatus === "starting")
    return { runId, state: "running" };
  if (turn?.state === "error" || sessionStatus === "error") return { runId, state: "error" };
  // A message sent after the last turn settled that has not started a turn yet.
  const settledAt = turn ? (turn.completedAt ?? turn.startedAt ?? turn.requestedAt) : null;
  if (
    thread.latestUserMessageAt &&
    (settledAt === null || thread.latestUserMessageAt > settledAt) &&
    pinnedRunId === null
  )
    return { runId, state: "pending" };
  if (turn === null) return { runId, state: "idle" };
  return { runId, state: turn.state === "interrupted" ? "interrupted" : "completed" };
}

const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(new Error("Remote tool call cancelled."));
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error("Remote tool call cancelled."));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });

export const peerRunners: Record<(typeof PEER_AGENT_TOOLS)[number], PeerRunner> = {
  synara_list_projects: async (_args, context) => {
    const shell = await readShell(context);
    const projects = shell.projects.filter((project) => project.kind === "project");
    return {
      environmentId: context.environmentId,
      projects: projects.slice(0, MAX_LISTED_PROJECTS).map((project) => ({
        environmentId: context.environmentId,
        projectId: project.id,
        title: project.title,
        workspaceName: workspaceName(project.workspaceRoot),
        isPinned: project.isPinned,
      })),
      totalProjects: projects.length,
      ...(shell.skipped > 0 ? { unreadableRows: shell.skipped } : {}),
    };
  },

  synara_list_threads: async (args, context) => {
    const shell = await readShell(context);
    const { matching, limit } = selectListedThreads(shell.threads, args);
    return {
      environmentId: context.environmentId,
      threads: matching.slice(0, limit).map((thread) => ({
        environmentId: context.environmentId,
        ...withoutLocalFields(summarizeThreadShell(thread, "")),
      })),
      totalMatching: matching.length,
      ...(shell.skipped > 0 ? { unreadableRows: shell.skipped } : {}),
    };
  },

  synara_read_thread: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const thread = await readDetail(context, threadId);
    const detail = summarizeThreadDetail({
      thread,
      cursor: readStringArg(args, "cursor"),
      messageLimit: readNumberArg(args, "messageLimit"),
      maxMessageChars: readNumberArg(args, "maxMessageChars"),
      messageIndex: readNumberArg(args, "messageIndex"),
      messageOffsetChars: readNumberArg(args, "messageOffsetChars"),
      messageId: readStringArg(args, "messageId"),
      messageVersion: readStringArg(args, "messageVersion"),
    });
    return { environmentId: context.environmentId, ...peerThreadSummary(detail) };
  },

  synara_read_thread_activity: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const turnId = readStringArg(args, "turnId") ?? null;
    const kinds = readStringArrayArg(args, "kinds") ?? [];
    const includeDetails = readBooleanArg(args, "includeDetails") ?? false;
    const limit = pageLimit(args, includeDetails);
    const filters = JSON.stringify({ turnId, kinds: [...kinds].toSorted() });
    const cursor = decodeActivityCursor(readStringArg(args, "cursor"), { threadId, filters });
    const thread = await readDetail(context, threadId);
    // Newest first by time then id: the pair is unique, so a cursor never skips or repeats a row.
    const ordered = thread.activities
      .filter((activity) => (turnId ? activity.turnId === turnId : true))
      .filter((activity) => (kinds.length > 0 ? kinds.includes(activity.kind) : true))
      .toSorted((a, b) =>
        a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
      );
    const older = cursor
      ? ordered.filter(
          (activity) =>
            activity.createdAt < cursor.beforeCreatedAt ||
            (activity.createdAt === cursor.beforeCreatedAt && activity.id < cursor.beforeId),
        )
      : ordered;
    const page = older.slice(0, limit);
    const oldest = page[page.length - 1];
    const hasOlder = older.length > limit;
    return {
      environmentId: context.environmentId,
      threadId,
      activities: page
        .map((activity) => ({
          activityId: activity.id,
          ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
          turnId: activity.turnId,
          tone: activity.tone,
          kind: activity.kind,
          summary: activity.summary.slice(0, MAX_TEXT_CHARS),
          createdAt: activity.createdAt,
          ...(includeDetails ? { detail: sanitizeDiagnosticValue(activity.payload) } : {}),
        }))
        .toReversed(),
      coverage: {
        source: "paired_computer_thread_snapshot",
        // The snapshot is what the computer keeps loaded for the thread, not its full journal.
        sourceComplete: false,
        pageHasOlder: hasOlder,
      },
      ...(hasOlder && oldest
        ? {
            nextCursor: encodeActivityCursor({
              threadId,
              filters,
              beforeCreatedAt: oldest.createdAt,
              beforeId: oldest.id,
            }),
          }
        : {}),
    };
  },

  synara_read_thread_events: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const eventTypes = readStringArrayArg(args, "eventTypes");
    const page = await readDiagnosticsPage(context, {
      source: "events",
      threadId,
      ...(readStringArg(args, "cursor") ? { cursor: readStringArg(args, "cursor") } : {}),
      ...(readNumberArg(args, "limit") !== undefined ? { limit: pageLimit(args, false) } : {}),
      ...(eventTypes && eventTypes.length > 0 ? { eventTypes } : {}),
      ...(readStringArg(args, "payloadMode")
        ? { payloadMode: readStringArg(args, "payloadMode") }
        : {}),
    });
    return { environmentId: context.environmentId, ...page };
  },

  synara_read_thread_runtime_events: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const eventTypes = readStringArrayArg(args, "eventTypes");
    const includeDetails = readBooleanArg(args, "includeDetails");
    const page = await readDiagnosticsPage(context, {
      source: "runtime",
      threadId,
      ...(readStringArg(args, "cursor") ? { cursor: readStringArg(args, "cursor") } : {}),
      ...(readNumberArg(args, "limit") !== undefined
        ? { limit: pageLimit(args, includeDetails ?? false) }
        : {}),
      ...(eventTypes && eventTypes.length > 0 ? { eventTypes } : {}),
      ...(readStringArg(args, "turnId") ? { turnId: readStringArg(args, "turnId") } : {}),
      ...(includeDetails !== undefined ? { includeDetails } : {}),
    });
    return { environmentId: context.environmentId, ...page };
  },

  synara_diagnose_thread: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const thread = await readDetail(context, threadId);
    // Each source is best effort: a computer that denies one still gets the rest diagnosed.
    const unavailable: string[] = [];
    const settle = async <T>(source: string, read: () => Promise<T>): Promise<T | null> => {
      try {
        return await read();
      } catch (error) {
        if (error instanceof GatewayToolError && error.code === "peer_offline") throw error;
        if (error instanceof GatewayToolError && error.code === "peer_revoked") throw error;
        unavailable.push(source);
        return null;
      }
    };
    const [blockersRaw, events, runtimeEvents] = [
      await settle("providerDeliveryBlockers", () =>
        call(context, ORCHESTRATION_WS_METHODS.listProviderDeliveryBlockers, {
          threadId,
          limit: 20,
        }),
      ),
      await settle("events", () =>
        readDiagnosticsPage(context, {
          source: "events",
          threadId,
          limit: 100,
          payloadMode: "summary",
        }),
      ),
      await settle("runtimeEvents", () =>
        readDiagnosticsPage(context, { source: "runtime", threadId, limit: 100 }),
      ),
    ];
    const blockers = (Array.isArray(blockersRaw) ? blockersRaw : []).flatMap((entry: unknown) =>
      isRecord(entry)
        ? [
            {
              eventSequence: entry.eventSequence,
              state: entry.state,
              attemptCount: entry.attemptCount,
              lastError: sanitizeDiagnosticValue(entry.lastError),
              lastReconciliationNote: sanitizeDiagnosticValue(entry.lastReconciliationNote),
            },
          ]
        : [],
    );
    const findings = [
      ...(pendingGateStatus(thread) !== null
        ? [
            {
              severity: "info",
              code: "waiting_for_owner",
              detail: `The thread is ${pendingGateStatus(thread)}; it will not continue until someone answers on that computer.`,
            },
          ]
        : []),
      ...((thread.session?.status === "starting" || thread.session?.status === "running") &&
      thread.session.activeTurnId === null &&
      thread.latestTurn?.state !== "running" &&
      projectedLifecycleAgeMs(thread, Date.now()) >= RUNTIME_RECONCILIATION_MAX_TURN_AGE_MS
        ? [
            {
              severity: "warning",
              code: "provider_lifecycle_stale",
              detail: `Session remains '${thread.session.status}' without an active provider turn beyond the recovery grace period; latest turn is '${thread.latestTurn?.state ?? "absent"}'. Check live provider ownership on that computer before recovery.`,
            },
          ]
        : []),
      ...(thread.session?.lastError
        ? [
            {
              severity: "error",
              code: "provider_session_error",
              detail: String(sanitizeDiagnosticValue(thread.session.lastError)),
            },
          ]
        : []),
      ...blockers.map((blocker) => ({
        severity: "error",
        code: "provider_delivery_blocked",
        detail: `Event ${String(blocker.eventSequence)} is ${String(blocker.state)} after ${String(blocker.attemptCount)} attempt(s).`,
      })),
    ];
    const recentActivity = thread.activities
      .toSorted((a, b) =>
        a.createdAt === b.createdAt ? (a.id < b.id ? 1 : -1) : a.createdAt < b.createdAt ? 1 : -1,
      )
      .slice(0, 50)
      .map((activity) => ({
        ...(activity.sequence !== undefined ? { sequence: activity.sequence } : {}),
        turnId: activity.turnId,
        kind: activity.kind,
        tone: activity.tone,
        summary: activity.summary.slice(0, MAX_TEXT_CHARS),
        createdAt: activity.createdAt,
      }))
      .toReversed();
    return {
      environmentId: context.environmentId,
      thread: peerThreadSummary(
        summarizeThreadDetail({ thread, messageLimit: 20, maxMessageChars: 2_000 }),
      ),
      findings,
      recentActivity,
      recentEvents: events?.events ?? [],
      recentRuntimeEvents: runtimeEvents?.events ?? [],
      providerDeliveryBlockers: blockers,
      coverage: {
        source: "paired_computer",
        // Operational incidents and the durable journal tail beyond one page stay on that computer.
        reduced: true,
        unavailable,
        events: events?.coverage ?? null,
        runtimeEvents: runtimeEvents?.coverage ?? null,
      },
    };
  },

  synara_wait_for_threads: async (args, context) => {
    const input = decodeWaitForThreadsInput(args);
    if (input.runIds && input.runIds.length !== input.threadIds.length)
      throw new ToolInputError('Argument "runIds" must have the same length as "threadIds".');
    const timeoutMs = Math.min(input.timeoutMs ?? WAIT_DEFAULT_MS, WAIT_DEFAULT_MS);
    const deadline = Date.now() + timeoutMs;
    const read = async () => {
      const shell = await readShell(context);
      const byId = new Map(shell.threads.map((thread) => [thread.id as string, thread]));
      return input.threadIds.map((threadId, index) => {
        const thread = byId.get(threadId);
        if (!thread)
          throw new GatewayToolError(
            "thread_not_found",
            `Thread "${threadId}" was not found on the paired computer.`,
          );
        const { runId, state } = waitState(thread, input.runIds?.[index] ?? null);
        return { threadId, runId, state, terminal: state !== "pending" && state !== "running" };
      });
    };
    let results = await read();
    let delay = WAIT_POLL_START_MS;
    while (results.some((result) => !result.terminal)) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await sleep(Math.min(delay, remaining), context.signal);
      results = await read();
      delay = Math.min(WAIT_POLL_MAX_MS, Math.ceil(delay * 1.5));
    }
    const timedOut = results.some((result) => !result.terminal);
    const summaryDeadline = Date.now() + WAIT_SUMMARY_BUDGET_MS;
    const threads = [];
    for (const result of results) {
      let summary: { summary: string | null; truncated: boolean } = {
        summary: null,
        truncated: false,
      };
      let error: string | null = null;
      if (result.terminal && result.runId !== null && Date.now() < summaryDeadline) {
        try {
          // A summary never holds the wait past its budget.
          const detail = await readDetail(
            context,
            result.threadId,
            AbortSignal.any([context.signal, AbortSignal.timeout(summaryDeadline - Date.now())]),
          );
          const message = detail.messages.findLast(
            (entry) =>
              entry.role === "assistant" &&
              entry.turnId === result.runId &&
              !isProviderApiErrorText(entry.text),
          );
          const text = summarizeWaitThreadText(message?.text);
          summary = { summary: text.summary, truncated: text.truncated };
          if (result.state === "error")
            error = redactedError(detail.session?.lastError ?? null) ?? "Turn failed.";
        } catch (readError) {
          // The state is already known; a summary that cannot be read is not a failed wait.
          if (readError instanceof GatewayToolError && readError.code === "peer_offline")
            throw readError;
          if (result.state === "error") error = "Turn failed.";
        }
      }
      threads.push({
        environmentId: context.environmentId,
        threadId: result.threadId,
        runId: result.runId,
        state: result.state,
        terminal: result.terminal,
        timedOut: !result.terminal && timedOut,
        summary: summary.summary,
        summaryTruncated: summary.truncated,
        error,
        readThread: {
          tool: "synara_read_thread",
          arguments: { environmentId: context.environmentId, threadId: result.threadId },
        },
      });
    }
    return {
      environmentId: context.environmentId,
      runIds: threads.map((thread) => thread.runId),
      allTerminal: threads.every((thread) => thread.terminal),
      timedOut,
      threads,
    };
  },

  synara_create_thread: async (args, context) => {
    const projectId = readStringArg(args, "projectId", { required: true })!;
    const prompt = readStringArg(args, "prompt", { required: true })!;
    const provider = Schema.decodeUnknownSync(ProviderKind)(
      readStringArg(args, "provider", { required: true }),
    );
    const model = readStringArg(args, "model", { required: true })!;
    refuseComputerInvocation(prompt);
    const threadId = randomUUID();
    const modelSelection = { provider, model };
    const createdAt = new Date().toISOString();
    // Step 2 (D16): a thread born from another computer always asks before acting.
    await call(
      context,
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      encodeCommand({
        type: "thread.create",
        commandId: randomUUID(),
        threadId,
        projectId,
        title: readStringArg(args, "title") ?? prompt.slice(0, 80),
        modelSelection,
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        envMode: "local",
        branch: null,
        worktreePath: null,
        createdAt,
      }),
    );
    await call(
      context,
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      encodeCommand({
        type: "thread.turn.start",
        commandId: randomUUID(),
        threadId,
        message: { messageId: randomUUID(), role: "user", text: prompt, attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt,
      }),
    );
    return {
      environmentId: context.environmentId,
      threadId,
      projectId,
      runtimeMode: "approval-required",
    };
  },

  synara_send_message: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const message = readStringArg(args, "message", { required: true })!;
    refuseComputerInvocation(message);
    const messageId = randomUUID();
    await call(
      context,
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      encodeCommand({
        type: "thread.turn.start",
        commandId: randomUUID(),
        threadId,
        message: { messageId, role: "user", text: message, attachments: [] },
        runtimeMode: "approval-required",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: new Date().toISOString(),
      }),
    );
    return { environmentId: context.environmentId, threadId, sent: true, messageId };
  },

  synara_interrupt_thread: async (args, context) => {
    const threadId = readStringArg(args, "threadId", { required: true })!;
    const thread = await readDetail(context, threadId);
    // The computer cannot tell an agent's interrupt from its owner's (it records `user`), so the
    // rule the local tool enforces is enforced here: an active goal is not stopped by an agent.
    if ((thread.goal ?? "").trim().length > 0 && thread.goalPausedAt == null)
      throw new ToolInputError(
        "An agent cannot interrupt a thread while its persistent goal is active. Continue working, complete the goal, or report a genuine blocker. The user can still stop the task from the interface.",
      );
    const activeTurnId = thread.session?.activeTurnId ?? null;
    const hadActiveTurn = activeTurnId !== null || thread.latestTurn?.state === "running";
    const dispatched = await call(
      context,
      ORCHESTRATION_WS_METHODS.dispatchCommand,
      encodeCommand({
        type: "thread.turn.interrupt",
        commandId: randomUUID(),
        threadId,
        createdAt: new Date().toISOString(),
      }),
    );
    return {
      environmentId: context.environmentId,
      threadId,
      interruptRequested: true,
      hadActiveTurn,
      activeTurnId,
      ...(isRecord(dispatched) && typeof dispatched.sequence === "number"
        ? { eventSequence: dispatched.sequence }
        : {}),
    };
  },
};
