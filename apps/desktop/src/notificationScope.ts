// FILE: notificationScope.ts
// Purpose: Resolves which computer a main-window alert belongs to. Peer threads reach the
//          main window over the peer relay (DEV-42), so their alerts carry the peer's
//          environment id; ledger identities and click routing are keyed by it.
// Layer: Desktop main-process helper (pure, unit-tested).

const MAX_ENVIRONMENT_ID_LENGTH = 256;
const MENU_ACTION_PEER_THREAD_PREFIX = "notification-open-peer-thread:";

export interface NotificationScope {
  /** Ledger prefix: `local` or `env:<environmentId>`. */
  readonly scope: string;
  /** Peer environment the alert belongs to; null for this computer. */
  readonly environmentId: string | null;
}

export const LOCAL_NOTIFICATION_SCOPE: NotificationScope = Object.freeze({
  scope: "local",
  environmentId: null,
});

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates the optional environment id the main window sends with an alert. Absent means
 * this computer; anything malformed is refused (null) instead of falling back to local,
 * so a peer alert can never claim or dismiss a local identity.
 */
export function resolveNotificationScope(environmentId: unknown): NotificationScope | null {
  if (environmentId === undefined || environmentId === null) return LOCAL_NOTIFICATION_SCOPE;
  if (typeof environmentId !== "string") return null;
  const trimmed = environmentId.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_ENVIRONMENT_ID_LENGTH ||
    hasControlCharacter(trimmed)
  ) {
    return null;
  }
  return { scope: `env:${trimmed}`, environmentId: trimmed };
}

/** Menu action the main window receives when a peer thread's alert is clicked. */
export function peerThreadMenuAction(environmentId: string, threadId: string): string {
  return `${MENU_ACTION_PEER_THREAD_PREFIX}${encodeURIComponent(environmentId)}/${encodeURIComponent(threadId)}`;
}
