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
