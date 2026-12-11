import { describe, expect, it } from "vitest";

import { isSynaraProviderHomePath, withoutInheritedAgentSession } from "./inheritedAgentEnv";

const agentHome = "/Users/me/.synara/userdata/provider-homes/claude/instance-616c74";

describe("withoutInheritedAgentSession", () => {
  it("drops an agent's Synara-managed Claude home and session markers", () => {
    const env = withoutInheritedAgentSession({
      HOME: "/Users/me",
      PATH: "/usr/bin",
      CLAUDE_CONFIG_DIR: `${agentHome}/.claude`,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: `${agentHome}/.claude`,
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "session",
      CLAUDE_CODE_MESSAGING_TOKEN: "token",
    });
    expect(env).toEqual({ HOME: "/Users/me", PATH: "/usr/bin" });
  });

  it("keeps an operator's own config directory", () => {
    const env = withoutInheritedAgentSession({
      CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
      CODEX_HOME: "/Users/me/.codex",
    });
    expect(env).toEqual({
      CLAUDE_CONFIG_DIR: "/Users/me/.claude-work",
      CODEX_HOME: "/Users/me/.codex",
    });
  });

  it("does not mutate the input", () => {
    const input = { CLAUDE_CONFIG_DIR: `${agentHome}/.claude` };
    withoutInheritedAgentSession(input);
    expect(input.CLAUDE_CONFIG_DIR).toBe(`${agentHome}/.claude`);
  });

  it("matches only a whole provider-homes segment", () => {
    expect(
      isSynaraProviderHomePath("C:\\Users\\me\\.synara\\userdata\\provider-homes\\codex"),
    ).toBe(true);
    expect(isSynaraProviderHomePath("/Users/me/my-provider-homes-notes")).toBe(false);
    expect(isSynaraProviderHomePath(undefined)).toBe(false);
  });
});
