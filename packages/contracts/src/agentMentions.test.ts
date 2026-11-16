import { describe, expect, it } from "vitest";

import {
  getAgentMentionAliases,
  getAgentMentionAutocompleteAliases,
  resolveAgentAlias,
} from "./agentMentions";

describe("agentMentions", () => {
  it("shows one preferred alias per Codex model in autocomplete", () => {
    expect(getAgentMentionAutocompleteAliases("codex")).toEqual([
      {
        alias: "sol",
        provider: "codex",
        kind: "model",
        model: "gpt-6-sol",
        displayName: "GPT-6 Sol",
        color: "violet",
      },
      {
        alias: "luna",
        provider: "codex",
        kind: "model",
        model: "gpt-6-luna",
        displayName: "GPT-6 Luna",
        color: "violet",
      },
      {
        alias: "5.5",
        provider: "codex",
        kind: "model",
        model: "gpt-5.5",
        displayName: "GPT-5.5",
        color: "violet",
      },
      {
        alias: "5.4",
        provider: "codex",
        kind: "model",
        model: "gpt-5.4",
        displayName: "GPT-5.4",
        color: "violet",
      },
      {
        alias: "mini",
        provider: "codex",
        kind: "model",
        model: "gpt-5.4-mini",
        displayName: "GPT-5.4 Mini",
        color: "fuchsia",
      },
      {
        alias: "5.3-codex",
        provider: "codex",
        kind: "model",
        model: "gpt-5.3-codex",
        displayName: "GPT-5.3 Codex",
        color: "teal",
      },
      {
        alias: "spark",
        provider: "codex",
        kind: "model",
        model: "gpt-5.3-codex-spark",
        displayName: "GPT-5.3 Codex Spark",
        color: "cyan",
      },
    ]);
  });

  it("shows provider-specific Claude subagents in autocomplete", () => {
    expect(getAgentMentionAutocompleteAliases("claudeAgent")).toEqual([
      {
        alias: "explore",
        provider: "claudeAgent",
        kind: "claude-subagent",
        agentName: "explore",
        displayName: "Explore",
        color: "cyan",
        description:
          "Read-only codebase explorer. Use for file discovery, code search, and gathering context before implementation.",
        prompt:
          "You are a focused codebase exploration specialist. Search broadly, gather the most relevant findings, and return a concise summary with the key files, evidence, and risks. Do not make code changes.",
        tools: ["Read", "Grep", "Glob"],
        model: "haiku",
      },
      {
        alias: "review",
        provider: "claudeAgent",
        kind: "claude-subagent",
        agentName: "review",
        displayName: "Code Review",
        color: "amber",
        description:
          "Bug and risk reviewer. Use for code review, regression hunting, and edge-case analysis.",
        prompt:
          "You are a senior code reviewer. Focus on behavioral regressions, correctness bugs, edge cases, and missing tests. Return findings first, then open questions, then a brief summary.",
        tools: ["Read", "Grep", "Glob"],
        model: "sonnet",
      },
      {
        alias: "build",
        provider: "claudeAgent",
        kind: "claude-subagent",
        agentName: "build",
        displayName: "Implementer",
        color: "violet",
        description:
          "Implementation teammate. Use for scoped code changes, debugging, and hands-on execution tasks.",
        prompt:
          "You are an implementation-focused coding teammate. Make targeted changes, validate assumptions with the available tools, and return a short implementation summary plus any remaining risks.",
        tools: ["Read", "Grep", "Glob", "Bash", "Edit", "Write", "MultiEdit"],
        model: "sonnet",
      },
      {
        alias: "plan",
        provider: "claudeAgent",
        kind: "claude-subagent",
        agentName: "plan",
        displayName: "Planner",
        color: "fuchsia",
        description:
          "Planning specialist. Use for breaking work into steps, evaluating approaches, and preparing execution plans.",
        prompt:
          "You are a planning specialist. Clarify goals, evaluate tradeoffs, identify edge cases, and return a concrete ordered plan with the main risks called out explicitly.",
        tools: ["Read", "Grep", "Glob", "TodoWrite"],
        model: "sonnet",
      },
      {
        alias: "opus-5.5",
        provider: "claudeAgent",
        kind: "claude-subagent",
        agentName: "opus-5-5",
        displayName: "Opus 5.5",
        color: "fuchsia",
        description:
          "General-purpose worker pinned to Opus 5.5, including when the parent uses an older Opus version. Omit the Agent tool model parameter to preserve this version.",
        prompt:
          "You are an implementation-focused coding teammate. Complete the assigned task with targeted changes and appropriate verification, respecting the user's model, effort, permissions, and project instructions. Return a concise report with results and remaining risks.",
        model: "claude-opus-5-5",
      },
    ]);
  });

  it("keeps compatibility aliases resolvable even when hidden from autocomplete", () => {
    const codexCompatAlias = resolveAgentAlias("codex", "codex");
    const claudeCompatAlias = resolveAgentAlias("reviewer", "claudeAgent");

    expect(getAgentMentionAliases("codex").map(({ alias }) => alias)).toContain("codex");
    expect(getAgentMentionAliases("codex").map(({ alias }) => alias)).toContain("5.3-spark");
    expect(getAgentMentionAliases("codex").map(({ alias }) => alias)).toContain("5.4-mini");
    expect(getAgentMentionAliases("claudeAgent").map(({ alias }) => alias)).toContain("reviewer");
    expect(getAgentMentionAliases("claudeAgent").map(({ alias }) => alias)).toContain("planner");
    const codexAutocomplete = getAgentMentionAutocompleteAliases("codex").map(({ alias }) => alias);
    expect(codexAutocomplete).toEqual(expect.arrayContaining(["5.3-codex", "spark", "mini"]));
    for (const hidden of ["codex", "5.3-spark", "5.4-mini"]) {
      expect(codexAutocomplete).not.toContain(hidden);
    }
    expect(
      new Set(getAgentMentionAutocompleteAliases("codex").map(({ model }) => model)).size,
    ).toBe(codexAutocomplete.length);

    expect(codexCompatAlias?.kind).toBe("model");
    expect(codexCompatAlias?.provider).toBe("codex");
    expect(codexCompatAlias?.kind === "model" ? codexCompatAlias.model : null).toBe(
      "gpt-5.3-codex",
    );
    expect(claudeCompatAlias?.kind).toBe("claude-subagent");
    expect(claudeCompatAlias?.provider).toBe("claudeAgent");
    expect(claudeCompatAlias?.kind === "claude-subagent" ? claudeCompatAlias.agentName : null).toBe(
      "review",
    );
  });
});
