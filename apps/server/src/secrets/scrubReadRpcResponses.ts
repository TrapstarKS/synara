import { ORCHESTRATION_WS_METHODS, WS_METHODS } from "@synara/contracts";
import { Effect, Stream } from "effect";

// Defense in depth for #267: data written before provider-ingestion scrubbing
// may still hold a known secret, so thread/activity and terminal read
// responses are masked on the way out. Only this explicit allowlist is
// wrapped; every other RPC is untouched.
//
// Live terminal output (`subscribeTerminalEvents`) is deliberately excluded:
// the renderer ACKs the bytes it received, so rewriting chunks would desync
// the PTY flow control. Its replayable history is covered by open/restart.
export const SECRET_SCRUBBED_READ_METHODS = [
  ORCHESTRATION_WS_METHODS.getSnapshot,
  ORCHESTRATION_WS_METHODS.getShellSnapshot,
  ORCHESTRATION_WS_METHODS.getThreadDetailSnapshot,
  ORCHESTRATION_WS_METHODS.searchThreads,
  ORCHESTRATION_WS_METHODS.replayEvents,
  ORCHESTRATION_WS_METHODS.subscribeShell,
  ORCHESTRATION_WS_METHODS.subscribeThread,
  WS_METHODS.subscribeOrchestrationDomainEvents,
  WS_METHODS.terminalOpen,
  WS_METHODS.terminalRestart,
] as const;

/**
 * Masks every string inside plain objects and arrays. Copy-on-write: a value
 * without a known secret is returned as the same reference, so it serializes
 * byte for byte as before. Class instances are left alone.
 */
// ponytail: walks the whole response even when no secret is registered; add a
// registry "is empty" fast path if large snapshots show up in profiles.
export function scrubSecretsDeep<T>(value: T, scrub: (text: string) => string): T {
  if (typeof value === "string") return scrub(value) as T;
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    for (let index = 0; index < value.length; index++) {
      const next = scrubSecretsDeep(value[index], scrub);
      if (next !== value[index]) (copy ??= value.slice())[index] = next;
    }
    return (copy ?? value) as T;
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    let copy: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
      const next = scrubSecretsDeep(item, scrub);
      if (next !== item) (copy ??= { ...(value as Record<string, unknown>) })[key] = next;
    }
    return (copy ?? value) as T;
  }
  return value;
}

/** Wraps only the allowlisted handlers so their success values are scrubbed. */
export function withReadResponseSecretScrub<H extends object>(
  handlers: H,
  scrub: (text: string) => string,
): H {
  const wrapped: Record<string, unknown> = { ...(handlers as Record<string, unknown>) };
  const clean = (value: unknown) => scrubSecretsDeep(value, scrub);
  for (const method of SECRET_SCRUBBED_READ_METHODS) {
    const handler = wrapped[method];
    if (typeof handler !== "function") continue;
    wrapped[method] = (...args: unknown[]) => {
      const result: unknown = handler(...args);
      if (Stream.isStream(result)) return Stream.map(result, clean);
      if (Effect.isEffect(result)) return Effect.map(result, clean);
      return result;
    };
  }
  return wrapped as H;
}
