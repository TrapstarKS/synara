// FILE: waitResultMessage.logic.ts
// Purpose: Reads the thread list out of a Synara wait delivery (the "Synara child thread
//          update" or "Results from the threads you were waiting on" user turn) so the
//          transcript can show it as one compact row. Display only: the agent always got
//          the full text.
// Layer: Web chat presentation logic (pure)
// Exports: parseWaitResultThreads, waitResultThreadStatus, currentWaitResultThreadStatus,
//          WaitResultThread

import type { DelegatedThreadStatus } from "~/lib/delegatedThreads";

export interface WaitResultThread {
  readonly threadId: string;
  readonly title: string | null;
  /** The state the delivery reported; null while the thread was still running. */
  readonly state: string | null;
}

// `- Title (thread-id), state completed, run …: excerpt` or `- thread-id, state error: …`
// (renderThreadResultLines). The id never holds spaces or parentheses, so the first
// "(id), state" is the real one even when the title or the excerpt holds parentheses.
const RESULT_LINE = /^- (.+?)(?: \(([^()\s]+)\))?, state ([a-z-]+)\b/u;
const RUNNING_LINE = /^- (.+?)(?: \(([^()\s]+)\))? is still running\.$/u;
// `<<<child_result {json}>>>` (formatOrchestraResults); child text cannot open one.
const ORCHESTRA_OPEN = "<<<child_result ";

function threadFromLine(match: RegExpExecArray, state: string | null): WaitResultThread {
  const [, name = "", id] = match;
  return id ? { threadId: id, title: name, state } : { threadId: name, title: null, state };
}

function orchestraThread(line: string): WaitResultThread | null {
  const end = line.lastIndexOf(">>>");
  if (end <= ORCHESTRA_OPEN.length) return null;
  try {
    const meta: unknown = JSON.parse(line.slice(ORCHESTRA_OPEN.length, end));
    if (typeof meta !== "object" || meta === null) return null;
    const { threadId, title, state } = meta as Record<string, unknown>;
    if (typeof threadId !== "string" || threadId.length === 0) return null;
    return {
      threadId,
      title: typeof title === "string" && title.length > 0 ? title : null,
      state: typeof state === "string" && state !== "running" ? state : null,
    };
  } catch {
    return null;
  }
}

/** Each thread the delivery reports on, once, in the order it lists them. */
export function parseWaitResultThreads(text: string): WaitResultThread[] {
  const threads = new Map<string, WaitResultThread>();
  let inResults = false;
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trimEnd();
    if (line === "<thread-results>") {
      inResults = true;
      continue;
    }
    if (line === "</thread-results>") {
      inResults = false;
      continue;
    }
    let thread: WaitResultThread | null = null;
    if (line.startsWith(ORCHESTRA_OPEN)) {
      thread = orchestraThread(line);
    } else if (inResults) {
      const result = RESULT_LINE.exec(line);
      const running = result ? null : RUNNING_LINE.exec(line);
      thread = result
        ? threadFromLine(result, result[3] ?? null)
        : running
          ? threadFromLine(running, null)
          : null;
    }
    if (thread && !threads.has(thread.threadId)) threads.set(thread.threadId, thread);
  }
  return [...threads.values()];
}

/** The delegated-thread status mark for a reported state. */
export function waitResultThreadStatus(state: string | null): DelegatedThreadStatus {
  switch (state) {
    case null:
      return "running";
    case "completed":
      return "done";
    case "error":
    case "failed":
      return "failed";
    default:
      return "stopped";
  }
}

/**
 * A thread's status now: its live state while this computer has it loaded, so a thread
 * that finished after the delivery stops reading as running; the delivered state otherwise.
 */
export function currentWaitResultThreadStatus(
  reported: string | null,
  live: DelegatedThreadStatus | null,
): DelegatedThreadStatus {
  return live ?? waitResultThreadStatus(reported);
}
