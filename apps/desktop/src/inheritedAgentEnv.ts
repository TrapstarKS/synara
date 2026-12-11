// An agent running inside Synara can restart the app from its own shell. The
// new backend then inherits that agent's provider session: its Claude config
// directory points at a Synara-managed account home, and the Claude Code
// session markers belong to a process that is gone. Native resume compares the
// config directory with the one each thread was saved under, so an inherited
// one blocks every thread that was created from the normal home.

// Directories a provider account owns. Only values inside a Synara-managed
// provider home are dropped; an operator's own global setting is kept.
const PROVIDER_HOME_KEYS = [
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
] as const;

// Markers of the Claude Code session that launched the restart.
const CLAUDE_SESSION_MARKER_KEYS = [
  "CLAUDECODE",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_CHILD_NOTES_DIR",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_EFFORT",
  "CLAUDE_PID",
] as const;

const PROVIDER_HOME_SEGMENT = /(?:^|[\\/])provider-homes(?:[\\/]|$)/;

export function isSynaraProviderHomePath(value: string | undefined): boolean {
  return value !== undefined && PROVIDER_HOME_SEGMENT.test(value.trim());
}

/** Returns a copy of `env` without a Synara agent's inherited provider session. */
export function withoutInheritedAgentSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env };
  for (const key of PROVIDER_HOME_KEYS) {
    if (isSynaraProviderHomePath(next[key])) delete next[key];
  }
  for (const key of CLAUDE_SESSION_MARKER_KEYS) delete next[key];
  return next;
}
