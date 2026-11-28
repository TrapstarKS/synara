// Denies foreground shell commands that block on long sleeps or sleep-polling
// loops. A blocked foreground command keeps the turn busy: steering, follow-ups
// and other work wait until it ends. Background commands notify on exit, so
// they are left alone.

export const MAX_FOREGROUND_SLEEP_SECONDS = 30;
export const MAX_BOUNDED_WAIT_SECONDS = 60;

const SLEEP_PATTERN = /(?:^|[\s;&|(`])sleep\s+(\d+(?:\.\d+)?)([smhd]?)(?=$|[\s;&|)`])/g;
const LOOP_WITH_SLEEP_PATTERN = /\b(?:while|until|for)\b[\s\S]*?\bdo\b[\s\S]*?\bsleep\b/;
const TIMEOUT_PREFIX_PATTERN = /^\s*(?:g?timeout)\s+(?:-\S+\s+)*(\d+(?:\.\d+)?)([smhd]?)\s/;

const UNIT_SECONDS: Record<string, number> = { "": 1, s: 1, m: 60, h: 3_600, d: 86_400 };

function toSeconds(value: string, unit: string): number {
  return Number(value) * (UNIT_SECONDS[unit] ?? 1);
}

const ALTERNATIVES =
  "Run it with run_in_background (you are notified when it exits), use a tool's own wait with a short timeout, or check once and continue other work.";

/** Returns a denial reason, or null when the command may run. */
export function blockingWaitDenial(command: string, runInBackground: boolean): string | null {
  if (runInBackground) return null;
  const timeout = TIMEOUT_PREFIX_PATTERN.exec(command);
  if (timeout && toSeconds(timeout[1]!, timeout[2]!) <= MAX_BOUNDED_WAIT_SECONDS) return null;

  let total = 0;
  for (const match of command.matchAll(SLEEP_PATTERN)) {
    const seconds = toSeconds(match[1]!, match[2]!);
    if (seconds > MAX_FOREGROUND_SLEEP_SECONDS) {
      return `Synara blocked a ${seconds}s foreground sleep (limit ${MAX_FOREGROUND_SLEEP_SECONDS}s). ${ALTERNATIVES}`;
    }
    total += seconds;
  }
  if (LOOP_WITH_SLEEP_PATTERN.test(command)) {
    return `Synara blocked a foreground sleep loop: repeated short sleeps still block the turn. Bound it with \`timeout ${MAX_BOUNDED_WAIT_SECONDS}\` or less, or: ${ALTERNATIVES}`;
  }
  if (total > MAX_FOREGROUND_SLEEP_SECONDS) {
    return `Synara blocked ${total}s of chained foreground sleeps (limit ${MAX_FOREGROUND_SLEEP_SECONDS}s). ${ALTERNATIVES}`;
  }
  return null;
}
