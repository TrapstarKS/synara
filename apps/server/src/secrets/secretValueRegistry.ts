import type { ServerSettings } from "@synara/contracts";
import { Effect, Layer, ServiceMap, Stream } from "effect";

import { SENSITIVE_PROVIDER_INSTANCE_CONFIG_KEYS, ServerSettingsService } from "../serverSettings";

// Known secret values (#267), held in memory only so text can be masked
// wherever they appear. Values are never logged, serialized, or persisted: the
// service object exposes functions only, so printing it reveals nothing.

export const SECRET_REDACTION = "[redacted]";
/** Shorter values would mask ordinary text. */
export const MIN_SECRET_LENGTH = 8;

export interface SecretValueRegistryShape {
  /** A separate lease per file, even when two files hold the same value. */
  readonly maskFile: (value: string, remainingMs: number) => () => void;
  /** Reference-counted: each register needs a matching unregister. */
  readonly register: (value: string) => Effect.Effect<void>;
  readonly unregister: (value: string) => Effect.Effect<void>;
  /** Replaces every known value, longest first, with `[redacted]`. */
  readonly scrubKnownSecrets: (text: string) => string;
  /** True when `text` ends with the start of a known value (a value split across stream chunks). */
  readonly endsWithSecretPrefix: (text: string) => boolean;
}

export class SecretValueRegistry extends ServiceMap.Service<
  SecretValueRegistry,
  SecretValueRegistryShape
>()("synara/secrets/SecretValueRegistry") {}

/** Sensitive provider values from materialized settings. */
export function sensitiveSettingsValues(settings: ServerSettings): Set<string> {
  const values = new Set<string>();
  for (const instance of Object.values(settings.providerInstances)) {
    for (const variable of instance.environment ?? []) {
      if (variable.sensitive && variable.value) values.add(variable.value);
    }
    const config = instance.config as Record<string, unknown> | undefined;
    if (config && typeof config === "object") {
      for (const key of SENSITIVE_PROVIDER_INSTANCE_CONFIG_KEYS) {
        const value = config[key];
        if (typeof value === "string" && value) values.add(value);
      }
    }
  }
  return values;
}

/** Applies `scrub` to every string in plain JSON-like data; returns the input when nothing changed. */
export function scrubSecretsInJson(value: unknown, scrub: (text: string) => string): unknown {
  if (typeof value === "string") return scrub(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const scrubbed = scrubSecretsInJson(item, scrub);
      if (scrubbed !== item) changed = true;
      return scrubbed;
    });
    return changed ? next : value;
  }
  if (value !== null && typeof value === "object") {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return value;
    let next: Record<string, unknown> | undefined;
    for (const [key, item] of Object.entries(value)) {
      const scrubbed = scrubSecretsInJson(item, scrub);
      if (scrubbed !== item) (next ??= { ...value })[key] = scrubbed;
    }
    return next ?? value;
  }
  return value;
}

export function makeSecretValueRegistry() {
  const registered = new Map<string, number>();
  let fromSettings = new Set<string>();
  let ordered: string[] | null = null;

  const known = () => {
    if (ordered === null) {
      ordered = [...new Set([...registered.keys(), ...fromSettings])]
        .filter((value) => value.length >= MIN_SECRET_LENGTH)
        .toSorted((a, b) => b.length - a.length);
    }
    return ordered;
  };

  function add(value: string) {
    if (value.length < MIN_SECRET_LENGTH) return;
    registered.set(value, (registered.get(value) ?? 0) + 1);
    ordered = null;
  }
  function remove(value: string) {
    const count = registered.get(value);
    if (count === undefined) return;
    if (count > 1) registered.set(value, count - 1);
    else registered.delete(value);
    ordered = null;
  }

  const fileTimers = new Set<NodeJS.Timeout>();
  const registry: SecretValueRegistryShape = {
    maskFile: (raw, remainingMs) => {
      const value = raw.trim();
      if (value.length < MIN_SECRET_LENGTH || remainingMs <= 0) return () => {};
      add(value);
      const release = () => {
        if (!fileTimers.delete(timer)) return;
        clearTimeout(timer);
        remove(value);
      };
      const timer = setTimeout(release, remainingMs).unref();
      fileTimers.add(timer);
      return release;
    },
    register: (value) => Effect.sync(() => add(value)),
    unregister: (value) => Effect.sync(() => remove(value)),
    scrubKnownSecrets: (text) => {
      let result = text;
      for (const value of known()) {
        if (result.includes(value)) result = result.replaceAll(value, SECRET_REDACTION);
      }
      return result;
    },
    endsWithSecretPrefix: (text) =>
      known().some((value) => {
        // Only suffixes shorter than the value can be an unfinished value.
        for (
          let index = text.indexOf(value[0]!, Math.max(0, text.length - value.length + 1));
          index !== -1;
          index = text.indexOf(value[0]!, index + 1)
        ) {
          if (value.startsWith(text.slice(index))) return true;
        }
        return false;
      }),
  };

  const setSettingsValues = (settings: ServerSettings) => {
    fromSettings = sensitiveSettingsValues(settings);
    ordered = null;
  };

  function clear() {
    for (const timer of fileTimers) clearTimeout(timer);
    fileTimers.clear();
    registered.clear();
    fromSettings.clear();
    ordered = null;
  }
  return { registry, setSettingsValues, clear };
}

export const SecretValueRegistryLive = Layer.effect(
  SecretValueRegistry,
  Effect.gen(function* () {
    const serverSettings = yield* ServerSettingsService;
    const { registry, setSettingsValues, clear } = makeSecretValueRegistry();
    yield* Effect.addFinalizer(() => Effect.sync(clear));

    // Subscribe before reading so a change racing startup is not lost; each
    // change carries the full settings, so applying it after the read is safe.
    yield* Effect.gen(function* () {
      const changes = yield* serverSettings.subscribeChanges;
      const initial = yield* serverSettings.ready.pipe(
        Effect.andThen(serverSettings.getSettings),
        // Deliberately no cause: it could quote settings content.
        Effect.catchCause(() =>
          Effect.logWarning("secret registry could not read settings").pipe(Effect.as(null)),
        ),
      );
      if (initial) setSettingsValues(initial);
      yield* Stream.runForEach(changes, (next) => Effect.sync(() => setSettingsValues(next)));
    }).pipe(Effect.forkScoped);

    return registry;
  }),
);
