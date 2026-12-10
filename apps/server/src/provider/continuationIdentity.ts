// FILE: continuationIdentity.ts
// Purpose: Identifies provider-native session storage independently from account/runtime options.
// Layer: Server provider utility.

import { homedir } from "node:os";
import path from "node:path";

import type { ProviderKind, ProviderStartOptions } from "@synara/contracts";

import { resolveBaseCodexHomePath, withoutInheritedCodexImportHome } from "../codexHomePaths.ts";
import { resolveCodexPathIdentity } from "../codexPathIdentity.ts";
import {
  prepareCodexHomeOverlay,
  prepareCodexHomeOverlayFromPreparedContinuationSource,
  readCodexSharedContinuationGeneration,
  type CodexProcessEnvInput,
} from "../codexProcessEnv.ts";
import { expandProviderAccountHomePath } from "../providerAccountHomePath.ts";

function canonicalStoragePath(value: string): string {
  return resolveCodexPathIdentity(value);
}

function codexContinuationInput(options: ProviderStartOptions | undefined): Pick<
  CodexProcessEnvInput,
  "homePath" | "shadowHomePath" | "accountId" | "explicitProviderEnvironment"
> & {
  readonly env: NodeJS.ProcessEnv;
} {
  const codex = options?.codex;
  // Native launches use the selected home as-is (no parent-overlay reinterpretation), so the
  // identity must not reinterpret it either; only the private import marker is stripped.
  return {
    env: { ...withoutInheritedCodexImportHome(process.env), ...codex?.environment },
    ...(codex?.environment ? { explicitProviderEnvironment: codex.environment } : {}),
    ...(codex?.homePath ? { homePath: codex.homePath } : {}),
    ...(codex?.shadowHomePath ? { shadowHomePath: codex.shadowHomePath } : {}),
    ...(codex?.accountId ? { accountId: codex.accountId } : {}),
  };
}

const CODEX_SHARED_CONTINUATION_V1_PREFIX = "codex:shared-v1:";
const CODEX_SHARED_CONTINUATION_V2_PREFIX = "codex:shared-v2:";
const CODEX_IMPORT_CONTINUATION_PREFIX = "codex:import-v1:";
const CODEX_SHARED_CONTINUATION_GENERATION_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type ParsedCodexSharedContinuationIdentity =
  | { readonly version: 1; readonly sourceIdentity: string }
  | {
      readonly version: 2;
      readonly generation: string;
      readonly sourceIdentity: string;
      readonly privateImport?: true;
    };

export function parseCodexSharedContinuationIdentity(
  value: string | undefined,
): ParsedCodexSharedContinuationIdentity | undefined {
  if (!value) return undefined;
  if (value.startsWith(CODEX_SHARED_CONTINUATION_V1_PREFIX)) {
    const sourceIdentity = value.slice(CODEX_SHARED_CONTINUATION_V1_PREFIX.length);
    return sourceIdentity ? { version: 1, sourceIdentity } : undefined;
  }
  const privateImport = value.startsWith(CODEX_IMPORT_CONTINUATION_PREFIX);
  if (!privateImport && !value.startsWith(CODEX_SHARED_CONTINUATION_V2_PREFIX)) return undefined;
  const generationStart = (
    privateImport ? CODEX_IMPORT_CONTINUATION_PREFIX : CODEX_SHARED_CONTINUATION_V2_PREFIX
  ).length;
  const generationEnd = value.indexOf(":", generationStart);
  if (generationEnd < 0) return undefined;
  const generation = value.slice(generationStart, generationEnd);
  const sourceIdentity = value.slice(generationEnd + 1);
  if (!CODEX_SHARED_CONTINUATION_GENERATION_PATTERN.test(generation) || !sourceIdentity) {
    return undefined;
  }
  return {
    version: 2,
    generation: generation.toLowerCase(),
    sourceIdentity,
    ...(privateImport ? { privateImport: true } : {}),
  };
}

export function codexSharedContinuationGeneration(
  identity: string | undefined,
): string | undefined {
  const parsed = parseCodexSharedContinuationIdentity(identity);
  return parsed?.version === 2 ? parsed.generation : undefined;
}

export function codexSharedContinuationIdentityIsSafeMigration(input: {
  readonly persistedIdentity: string;
  readonly currentIdentity: string | undefined;
}): boolean {
  const persisted = parseCodexSharedContinuationIdentity(input.persistedIdentity);
  const current = parseCodexSharedContinuationIdentity(input.currentIdentity);
  return (
    persisted?.version === 1 &&
    current?.version === 2 &&
    !current.privateImport &&
    persisted.sourceIdentity === current.sourceIdentity
  );
}

// Keep the launch bound to the selected account's base home as well as Synara's store.
function privateCodexStorageIdentity(
  importHome: string,
  input: ReturnType<typeof codexContinuationInput>,
): string {
  return JSON.stringify([
    canonicalStoragePath(importHome),
    canonicalStoragePath(resolveBaseCodexHomePath(input.env, input.homePath)),
  ]);
}

// Interactive Codex sessions use the native home directly, so there is no overlay to
// materialize before evaluating a persisted resume cursor. Only imported conversations
// run in Synara's private import overlay, which must be repaired (never recreated) first.
export async function prepareProviderContinuationIdentity(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
  persistedIdentity: string | undefined,
  codexImportHome?: string,
): Promise<string | undefined> {
  if (provider === "codex" && codexImportHome) {
    const continuationInput = codexContinuationInput(options);
    const persistedSharedIdentity = parseCodexSharedContinuationIdentity(persistedIdentity);
    if (
      !persistedSharedIdentity ||
      persistedSharedIdentity.version !== 2 ||
      !persistedSharedIdentity.privateImport ||
      persistedSharedIdentity.sourceIdentity !==
        privateCodexStorageIdentity(codexImportHome, continuationInput)
    ) {
      throw new Error("Synara's Codex import storage changed. Restore it before resuming.");
    }
    await prepareCodexHomeOverlayFromPreparedContinuationSource({
      ...continuationInput,
      codexImportHome,
      expectedSharedContinuationGeneration: persistedSharedIdentity.generation,
    });
  }
  return providerContinuationIdentity(provider, options, codexImportHome);
}

export async function prepareProviderContinuationIdentityForExplicitResume(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
): Promise<string | undefined> {
  return providerContinuationIdentity(provider, options);
}

// External imports into the native home need no preparation; private imports do.
export async function prepareProviderContinuationIdentityForImport(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
  codexImportHome?: string,
): Promise<string | undefined> {
  // Native imports share the native home, so only Synara's private import store is prepared.
  if (provider === "codex" && codexImportHome) {
    await prepareCodexHomeOverlay({ ...codexContinuationInput(options), codexImportHome });
  }
  return providerContinuationIdentity(provider, options, codexImportHome);
}

/**
 * Returns the identity of the storage that owns a provider-native resume
 * cursor. Account auth, binary paths, and turn settings deliberately do not
 * participate: Codex threads resume only from the native home that owns them.
 */
export function providerContinuationIdentity(
  provider: ProviderKind,
  options: ProviderStartOptions | undefined,
  codexImportHome?: string,
): string | undefined {
  switch (provider) {
    case "codex": {
      if (codexImportHome) {
        const generation = readCodexSharedContinuationGeneration({ codexImportHome });
        return generation
          ? `${CODEX_IMPORT_CONTINUATION_PREFIX}${generation}:${privateCodexStorageIdentity(codexImportHome, codexContinuationInput(options))}`
          : undefined;
      }
      const continuationInput = codexContinuationInput(options);
      return `codex:native-v1:${canonicalStoragePath(
        resolveBaseCodexHomePath(
          continuationInput.env,
          continuationInput.shadowHomePath ?? continuationInput.homePath,
        ),
      )}`;
    }
    case "claudeAgent": {
      const claude = options?.claudeAgent;
      const env = { ...process.env, ...claude?.environment };
      const fallbackHome = homedir();
      const explicitHome = claude?.homePath?.trim();
      // An explicit home deliberately drops an inherited CLAUDE_CONFIG_DIR;
      // without one, the final merged environment remains authoritative.
      const configuredRoot = explicitHome
        ? claude?.environment?.CLAUDE_CONFIG_DIR?.trim()
        : env.CLAUDE_CONFIG_DIR?.trim();
      const effectiveHome = explicitHome
        ? expandProviderAccountHomePath(explicitHome, fallbackHome)
        : env.HOME?.trim() || fallbackHome;
      const storageRoot = configuredRoot
        ? expandProviderAccountHomePath(configuredRoot, effectiveHome)
        : path.join(effectiveHome, ".claude");
      return `claudeAgent:${canonicalStoragePath(storageRoot)}`;
    }
    default:
      return undefined;
  }
}
