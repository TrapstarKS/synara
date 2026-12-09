// Detects an agent retrying the same failing action: the same action kind and
// normalized target failing with the same normalized error repeatedly within a
// short window. Pure: no I/O and no provider knowledge; callers own scoping
// (one guard per thread/turn/agent) and what to do once it fires.
//
// Not a generalization of agentGateway/computerProgressGuard.ts: that guard keys
// on resolved desktop targets, tracks uncertain-delivery cycles and admission
// codes, and blocks dispatch. Those keys and effects are specific to computer
// use; this one only matches failure signatures across any tool.

import { createHash } from "node:crypto";
import { stripVTControlCharacters } from "node:util";

import { wrapPromptBlock } from "./trapFastMode.ts";

export const REPEATED_FAILURE_WINDOW = 8;
export const REPEATED_FAILURE_THRESHOLD = 3;

/**
 * Hidden note for providers without a native deny hook (FAST-13): sent once on
 * the next turn start after the guard fires. Same wording as Claude's deny.
 */
export const REPEATED_FAILURE_NOTE_BLOCK = wrapPromptBlock(
  "synara_loop_guard",
  "Same action failed 3 times with the same error; change approach or report the blocker.",
);

/**
 * Level 2 (FAST-16): the note was delivered and the same failure repeated, so
 * Synara stopped the turn. Shown as a runtime warning; the web matches the
 * native event type to localize the row.
 */
export const REPEATED_FAILURE_STOP_NATIVE_EVENT_TYPE = "synara.loop-guard/stopped";
export const REPEATED_FAILURE_STOP_MESSAGE =
  "Synara stopped this turn: the same action kept failing with the same error after the loop note.";

export interface RepeatedFailureEvent {
  /** Action type, e.g. the tool name. */
  readonly kind: string;
  /** Target or command of the action. */
  readonly target: string;
  readonly ok: boolean;
  /** Error output when the action failed. */
  readonly error?: string;
  /** A successful mutating action (an edit, a write) counts as progress. */
  readonly mutating?: boolean;
}

export interface RepeatedFailureResult {
  readonly suspicious: boolean;
  /** Hash of action + normalized error; null for successes. */
  readonly signature: string | null;
  readonly count: number;
}

const TEMP_PATH_PATTERN =
  /(?:\/private)?\/var\/folders\/[^\s'"`]*|\/tmp\/[^\s'"`]*|[A-Za-z]:\\[^\s'"`]*\\Temp\\[^\s'"`]*/g;
const DURATION_PATTERN = /\b\d+(?:\.\d+)?\s?(?:ns|µs|us|ms|s|sec|secs|seconds|m|min|minutes|h)\b/g;
const NUMBER_PATTERN = /\d+(?:\.\d+)?/g;

export function normalizeFailureText(text: string): string {
  return stripVTControlCharacters(text)
    .replace(TEMP_PATH_PATTERN, "<tmp>")
    .replace(DURATION_PATTERN, "<duration>")
    .replace(NUMBER_PATTERN, "#")
    .replace(/\s+/g, " ")
    .trim();
}

const actionKey = (event: RepeatedFailureEvent): string =>
  JSON.stringify([event.kind, event.target.replace(/\s+/g, " ").trim()]);

const digest = (value: string): string => createHash("sha256").update(value).digest("base64url");

export class RepeatedFailureGuard {
  // Last failures, oldest first. Successes do not occupy the window.
  private failures: Array<{ readonly action: string; readonly signature: string }> = [];

  record(event: RepeatedFailureEvent): RepeatedFailureResult {
    const action = actionKey(event);
    if (event.ok) {
      // A mutating success is progress for everything; any success clears its own action.
      this.failures = event.mutating ? [] : this.failures.filter((f) => f.action !== action);
      return { suspicious: false, signature: null, count: 0 };
    }

    const signature = digest(JSON.stringify([action, normalizeFailureText(event.error ?? "")]));
    // The same action failing differently is progress: forget its older errors.
    this.failures = this.failures.filter((f) => f.action !== action || f.signature === signature);
    this.failures.push({ action, signature });
    if (this.failures.length > REPEATED_FAILURE_WINDOW) this.failures.shift();

    const count = this.failures.filter((f) => f.signature === signature).length;
    return { suspicious: count >= REPEATED_FAILURE_THRESHOLD, signature, count };
  }

  reset(): void {
    this.failures = [];
  }
}

// FAST-63 (D16): green-check memory and watch-mode detection for Bash. Pure
// classification; the caller decides when the mode applies and owns scoping.

export const WATCH_MODE_DENIAL =
  "Watch mode blocks the turn; run the check once (e.g. vitest run).";
export const GREEN_RECHECK_DENIAL =
  "This check already passed and nothing changed since; reuse the result.";

/** Commands treated as checks. Callers may pass their own list. */
export const DEFAULT_CHECK_COMMAND_PATTERNS: ReadonlyArray<RegExp> = [
  /\boxfmt\b.*\s--check\b/,
  /\boxlint\b/,
  /\b(?:tsc|tsrs|tsgo)\b.*\s--noEmit\b/,
  /\bvitest\s+run\b/,
  /\bbun\s+run\s+(?:--cwd\s+\S+\s+)?(?:test|lint|typecheck|fmt:check)\b/,
  /\bnpm\s+(?:run\s+)?test\b/,
];

// Read-only commands that may sit next to a check without making it mutating.
const READ_ONLY_COMMANDS = new Set([
  "cat",
  "cd",
  "echo",
  "head",
  "ls",
  "printf",
  "pwd",
  "rg",
  "grep",
  "stat",
  "tail",
  "true",
  "wc",
  "which",
]);
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  "diff",
  "log",
  "merge-base",
  "rev-parse",
  "show",
  "status",
]);

const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

// Splits on control operators. Quoting is ignored on purpose: a misread only
// makes a command look mutating or non-check, which never denies a check.
const commandSegments = (command: string): string[] =>
  command
    .split(/&&|\|\||[;|\n]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

// Words of one segment without leading env assignments; a path to a program
// (node_modules/.bin/vitest) is reduced to its name.
const segmentWords = (segment: string): string[] => {
  const words = segment.split(/\s+/);
  let start = 0;
  while (start < words.length && ENV_ASSIGNMENT.test(words[start]!)) start += 1;
  return words.slice(start).map((word) => word.slice(word.lastIndexOf("/") + 1));
};

const isReadOnlySegment = (segment: string): boolean => {
  const [program, subcommand] = segmentWords(segment);
  if (program === undefined) return true;
  if (program === "git")
    return subcommand !== undefined && READ_ONLY_GIT_SUBCOMMANDS.has(subcommand);
  if (program === "sed") return /^sed\s+-n\s/.test(segment) && !/\s-i/.test(segment);
  return READ_ONLY_COMMANDS.has(program);
};

/**
 * A Bash command is a check when every segment is a check or a known read and
 * at least one is a check. Redirection or substitution disqualifies it.
 */
export function isCheckCommand(
  command: string,
  patterns: ReadonlyArray<RegExp> = DEFAULT_CHECK_COMMAND_PATTERNS,
): boolean {
  if (/[<>`]|\$\(/.test(command)) return false;
  let checks = 0;
  for (const segment of commandSegments(command)) {
    if (patterns.some((pattern) => pattern.test(segment))) checks += 1;
    else if (!isReadOnlySegment(segment)) return false;
  }
  return checks > 0;
}

/** True when a Bash command is known not to change the tree. */
export function isReadOnlyCommand(command: string): boolean {
  if (/[<>`]|\$\(/.test(command)) return false;
  return commandSegments(command).every(isReadOnlySegment);
}

const VITEST_ONE_SHOT = new Set([
  "run",
  "related",
  "list",
  "--run",
  "--version",
  "-v",
  "--help",
  "-h",
]);

const isWatchSegment = (segment: string): boolean => {
  if (isReadOnlySegment(segment)) return false;
  const words = segmentWords(segment);
  if (words.some((word) => word === "--watch" || word === "--watchAll")) return true;
  const vitest = words.indexOf("vitest");
  if (vitest !== -1 && !words.slice(vitest + 1).some((word) => VITEST_ONE_SHOT.has(word))) {
    return true;
  }
  if (words.some((word) => word === "tsc" || word === "tsgo" || word === "tsdown")) {
    if (words.includes("-w")) return true;
  }
  const vite = words.indexOf("vite");
  if (
    vite !== -1 &&
    !["build", "--version", "-v", "--help", "-h"].includes(words[vite + 1] ?? "")
  ) {
    return true;
  }
  return /\b(?:bun|npm|pnpm|yarn)\s+run\s+(?:--cwd\s+\S+\s+)?dev(?:[\w:-]*)(?:\s|$)/.test(
    `${segment} `,
  );
};

/** Watch or foreground-server commands; a background run is never one. */
export function isWatchModeCommand(command: string, runInBackground = false): boolean {
  return !runInBackground && commandSegments(command).some(isWatchSegment);
}

/** Normalized signature of a check run: command text and working directory. */
export function checkSignature(command: string, cwd = ""): string {
  return digest(JSON.stringify([cwd, command.replace(/\s+/g, " ").trim()]));
}

/**
 * Remembers checks that passed with no mutating action since. A check counts
 * as green only when no mutation started between its start and its success,
 * so a check racing a parallel edit is never remembered.
 */
export class GreenCheckGuard {
  private readonly greens = new Set<string>();
  private readonly running = new Map<
    string,
    { readonly signature: string; readonly seq: number }
  >();
  private mutationSeq = 0;

  /** Call when a check starts; `id` is the tool use id. */
  startCheck(id: string, signature: string): void {
    this.running.set(id, { signature, seq: this.mutationSeq });
  }

  recordSuccess(id: string): void {
    const run = this.running.get(id);
    this.running.delete(id);
    if (run !== undefined && run.seq === this.mutationSeq) this.greens.add(run.signature);
  }

  /** A failed check is never treated as green. */
  recordFailure(id: string): void {
    const run = this.running.get(id);
    this.running.delete(id);
    if (run !== undefined) this.greens.delete(run.signature);
  }

  isGreenRecheck(signature: string): boolean {
    return this.greens.has(signature);
  }

  /** Any mutating action, started or finished, forgets every green check. */
  noteMutation(): void {
    this.mutationSeq += 1;
    this.greens.clear();
  }
}
