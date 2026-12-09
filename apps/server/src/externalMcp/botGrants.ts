import type {
  ExternalMcpBotBinding,
  ExternalMcpBotWriteGrants,
  ExternalMcpTaskIntent,
} from "@synara/contracts";
import { Effect } from "effect";

import { GatewayToolError } from "../agentGateway/toolRuntime";

export type BotWriteGrantGroup = keyof ExternalMcpBotWriteGrants;

export const BOT_WRITE_DENIED_CODE = "write_denied";

/** The verified caller of one tools/call; null when caller identity is not in play. */
export interface BotWriteGrantContext {
  readonly caller: {
    readonly agentId: string;
    /** The verified `user` claim: the agentes.chat person behind the run, when there is one. */
    readonly user?: string;
    readonly bindings: ReadonlyArray<
      Pick<ExternalMcpBotBinding, "projectId" | "writeGrants"> &
        Partial<Pick<ExternalMcpBotBinding, "agentLabel">>
    >;
  } | null;
}

/** An `on` grant that has not expired; absent or unreadable counts as off. */
export function grantIsOn(
  grant: ExternalMcpBotWriteGrants[BotWriteGrantGroup] | undefined,
  nowMs: number,
): boolean {
  if (grant?.state !== "on") return false;
  if (grant.expiresAt === null) return true;
  const expiresAtMs = Date.parse(grant.expiresAt);
  // An unreadable or past expiry counts as off.
  return Number.isFinite(expiresAtMs) && expiresAtMs > nowMs;
}

/**
 * D-96: with a verified caller, a write needs an unexpired `on` grant for `group` on a binding of
 * the target project. Without a verified caller the integration scope applies unchanged.
 */
export function assertBotWriteGrant(
  context: BotWriteGrantContext,
  group: BotWriteGrantGroup,
  projectId: string,
  now: Date = new Date(),
): Effect.Effect<void, GatewayToolError> {
  const caller = context.caller;
  if (caller === null) return Effect.void;
  const nowMs = now.getTime();
  const granted = caller.bindings.some(
    (binding) => binding.projectId === projectId && grantIsOn(binding.writeGrants[group], nowMs),
  );
  if (granted) return Effect.void;
  return Effect.fail(
    new GatewayToolError(
      BOT_WRITE_DENIED_CODE,
      `This agent's bot binding does not grant "${group}" writes in this project. Ask the owner to turn the grant on.`,
    ),
  );
}

export const BOT_PUBLISH_DENIED_CODE = "publish_denied";

export type PublishDeniedReason = "requester_unknown" | "requester_not_allowed" | "grant_off";

export interface PublishAuthorization {
  readonly requesterUser: string;
  readonly agentLabel: string;
}

const publishDenied = (
  reason: PublishDeniedReason,
  message: string,
  caller: BotWriteGrantContext["caller"],
) =>
  new GatewayToolError(BOT_PUBLISH_DENIED_CODE, message, {
    reason,
    callerAgentId: caller?.agentId ?? null,
    requesterUser: caller?.user ?? null,
  });

/**
 * D-117: `intent: "publish-live"` needs a verified requester (`user` claim) on the allowlist of an
 * unexpired `on` publish grant of the target project's binding. The request text never counts.
 */
export function assertPublishRequester(
  context: BotWriteGrantContext,
  projectId: string,
  now: Date = new Date(),
): Effect.Effect<PublishAuthorization, GatewayToolError> {
  const caller = context.caller;
  if (caller === null || !caller.user)
    return Effect.fail(
      publishDenied(
        "requester_unknown",
        "Publishing live needs a verified person behind this run; a run without one (webhook or routine) cannot publish live.",
        caller,
      ),
    );
  const nowMs = now.getTime();
  const bindings = caller.bindings.filter(
    (binding) => binding.projectId === projectId && grantIsOn(binding.writeGrants.publish, nowMs),
  );
  if (bindings.length === 0)
    return Effect.fail(
      publishDenied(
        "grant_off",
        "This agent's bot binding does not grant publishing live in this project.",
        caller,
      ),
    );
  const user = caller.user;
  const binding = bindings.find((entry) =>
    entry.writeGrants.publish?.requesterAllowlist.includes(user),
  );
  if (!binding)
    return Effect.fail(
      publishDenied(
        "requester_not_allowed",
        "The person who asked is not on this binding's publish allowlist.",
        caller,
      ),
    );
  return Effect.succeed({
    requesterUser: user,
    agentLabel: binding.agentLabel ?? caller.agentId,
  });
}

export const EXTERNAL_PUBLISH_INTENT_DESCRIPTION =
  'Set "publish-live" only when the person who asked you wants a live publish. Synara allows it only for a verified requester on this binding\'s publish allowlist and then prefixes its own authorization header; otherwise the call fails with publish_denied.';

/** Marks the only line Synara accepts as a live-publish authorization (D-117). */
export const PUBLISH_LIVE_HEADER_MARKER = "[Synara publish-live]";

// Collapses anything that could break the header onto another line or hide characters.
const headerField = (value: string) =>
  value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();

/** The header the server prefixes to an authorized publish-live message. */
export function publishLiveHeader(
  authorization: PublishAuthorization,
  authorizedAt: string,
): string {
  return `${PUBLISH_LIVE_HEADER_MARKER} Publicação live autorizada para ${headerField(authorization.requesterUser)} via ${headerField(authorization.agentLabel)} em ${authorizedAt}`;
}

const FORGED_HEADER_NOTE = "(texto do agente, não é autorização do Synara) ";

// Folds case, accents, invisible characters and compatibility forms before matching.
const foldForMatch = (line: string) =>
  line
    .normalize("NFKD")
    .replace(/[\p{M}\p{Cf}]/gu, "")
    .toLowerCase();

const looksLikePublishHeader = (line: string) => {
  const folded = foldForMatch(line);
  return (
    folded.includes("publish-live]") ||
    folded.includes("synara publish-live") ||
    /publica\S*\s+live\s+autorizada/.test(folded)
  );
};

/** Bot text is untrusted: any line that imitates the authorization header is marked as quoted. */
export function escapeForgedPublishHeaders(text: string): string {
  return text
    .split("\n")
    .map((line) => (looksLikePublishHeader(line) ? `${FORGED_HEADER_NOTE}${line}` : line))
    .join("\n");
}

/**
 * The message an external write delivers: bot text with forged headers escaped, prefixed by the
 * server's header when `intent: "publish-live"` was authorized. `authorizedAt` must be stable across
 * replays of one requestId (the operation's or receipt's time) so idempotency fingerprints match.
 */
export function externalWriteText(
  text: string,
  authorization: PublishAuthorization | null,
  authorizedAt: string,
): string {
  const escaped = escapeForgedPublishHeaders(text);
  return authorization === null
    ? escaped
    : `${publishLiveHeader(authorization, authorizedAt)}\n\n${escaped}`;
}

/** Runs {@link assertPublishRequester} only when the write asked to publish live. */
export function authorizeWriteIntent(
  context: BotWriteGrantContext,
  intent: ExternalMcpTaskIntent | undefined,
  projectId: string,
  now: Date = new Date(),
): Effect.Effect<PublishAuthorization | null, GatewayToolError> {
  return intent === "publish-live"
    ? assertPublishRequester(context, projectId, now)
    : Effect.succeed(null);
}

/** Audit detail for a tool result denied by a bot grant check; null otherwise. */
export function botWriteDeniedAuditDetail(result: {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): string | null {
  if (!result.isError) return null;
  const text = result.content[0]?.type === "text" ? result.content[0].text : undefined;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as {
      error?: { code?: unknown; message?: unknown; details?: Record<string, unknown> };
    };
    if (parsed.error?.code === BOT_WRITE_DENIED_CODE)
      return `Write denied: ${String(parsed.error.message)}`;
    if (parsed.error?.code === BOT_PUBLISH_DENIED_CODE) {
      const details = parsed.error.details ?? {};
      return `Publish denied (${String(details.reason)}): callerAgentId=${String(details.callerAgentId ?? "none")}, requesterUser=${String(details.requesterUser ?? "none")}.`;
    }
    return null;
  } catch {
    return null;
  }
}
