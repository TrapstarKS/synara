import type { ExternalMcpBotBinding, ExternalMcpBotWriteGrants } from "@synara/contracts";
import { Effect } from "effect";

import { GatewayToolError } from "../agentGateway/toolRuntime";

export type BotWriteGrantGroup = keyof ExternalMcpBotWriteGrants;

export const BOT_WRITE_DENIED_CODE = "write_denied";

/** The verified caller of one tools/call; null when caller identity is not in play. */
export interface BotWriteGrantContext {
  readonly caller: {
    readonly agentId: string;
    readonly bindings: ReadonlyArray<Pick<ExternalMcpBotBinding, "projectId" | "writeGrants">>;
  } | null;
}

function grantIsOn(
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

/** Audit detail for a tool result denied by {@link assertBotWriteGrant}; null otherwise. */
export function botWriteDeniedAuditDetail(result: {
  readonly isError?: boolean;
  readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
}): string | null {
  if (!result.isError) return null;
  const text = result.content[0]?.type === "text" ? result.content[0].text : undefined;
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as { error?: { code?: unknown; message?: unknown } };
    if (parsed.error?.code !== BOT_WRITE_DENIED_CODE) return null;
    return `Write denied: ${String(parsed.error.message)}`;
  } catch {
    return null;
  }
}
