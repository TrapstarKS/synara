// FILE: providerUsageSummary.ts
// Purpose: Builds `server.readProviderUsageSummary`, the provider-account usage a paired
//          computer's Usage section needs for a thread of this computer: windows, percentages,
//          reset times and display labels, without account identity, credentials or paths.
// Layer: Server RPC projection
// Depends on: the live usage snapshots `providerUsage.listProviderUsage` returns.

import type {
  ProviderInstanceId,
  ServerProviderUsageSnapshot,
  ServerProviderUsageSummary,
  ServerProviderUsageSummaryLine,
} from "@synara/contracts";

const MAX_DETAIL_CHARS = 300;

// Usage lines a provider adds to name the signed-in account (Grok "Account" email, API key
// name, organization or team). They identify the person, never a quota.
const IDENTITY_LABEL =
  /^\s*(account|e-?mail|user(name)?|login|org(anization)?|team|workspace|tenant|key|api key|id|token)\b/i;
const EMAIL = /[^\s@<>()"']+@[^\s@<>()"']+\.[^\s@<>()"']+/;
// Absolute or home-relative paths on this computer (POSIX and Windows).
const PATH_LIKE =
  /(?:^|[\s"'(=])(?:[A-Za-z]:[\\/]|\\\\|~[\\/]|\/(?:Users|home|var|etc|tmp|opt|private|root|mnt|Volumes)\/)/;
// Opaque ids and tokens: a UUID or any long run of key characters.
const OPAQUE_TOKEN = /[A-Za-z0-9_-]{32,}/;

/** True when the text could carry an email, a path on this computer or an id/token. */
export function looksIdentifying(text: string): boolean {
  return EMAIL.test(text) || PATH_LIKE.test(text) || OPAQUE_TOKEN.test(text);
}

function safeText(text: string | undefined): string | undefined {
  return text !== undefined && text.trim().length > 0 && !looksIdentifying(text) ? text : undefined;
}

function summarizeLines(
  lines: ServerProviderUsageSnapshot["usageLines"],
): ServerProviderUsageSummaryLine[] {
  return lines.flatMap((line) => {
    if (IDENTITY_LABEL.test(line.label)) return [];
    const label = safeText(line.label);
    const value = safeText(line.value);
    if (!label || !value) return [];
    // A subtitle with identity is dropped alone: the line still reads without it.
    const subtitle = safeText(line.subtitle);
    return [{ label, value, ...(subtitle ? { subtitle } : {}) }];
  });
}

/**
 * Copies only what the Usage section draws. Account ids, emails, organizations, key names,
 * credential sources, banked-reset ids and free-form detail that names an account or a path
 * stay on this computer; limits and plan names are kept only when they carry no identity.
 */
export function buildProviderUsageSummary(
  snapshots: ReadonlyArray<ServerProviderUsageSnapshot>,
): ServerProviderUsageSummary[] {
  return snapshots.map((snapshot): ServerProviderUsageSummary => {
    const planName = safeText(snapshot.planName);
    const detail = safeText(snapshot.detail)?.slice(0, MAX_DETAIL_CHARS);
    return {
      provider: snapshot.provider,
      instanceId: (snapshot.instanceId ?? snapshot.provider) as ProviderInstanceId,
      updatedAt: snapshot.updatedAt,
      limits: snapshot.limits.flatMap((limit) => {
        const window = safeText(limit.window);
        return window ? [{ ...limit, window }] : [];
      }),
      usageLines: summarizeLines(snapshot.usageLines),
      ...(snapshot.status ? { status: snapshot.status } : {}),
      ...(planName ? { planName } : {}),
      ...(detail ? { detail } : {}),
      ...(snapshot.stale !== undefined ? { stale: snapshot.stale } : {}),
    };
  });
}
