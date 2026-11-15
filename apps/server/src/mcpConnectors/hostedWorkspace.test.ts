import { describe, it, expect } from "vitest";
import { hostedWorkspaceToolData, projectHostedWorkspaceOverview } from "./hostedWorkspace";

describe("hosted workspace projections", () => {
  it("retains only bounded display fields and same-origin links", () => {
    const result = projectHostedWorkspaceOverview("https://workspace.example", {
      agents: {
        agents: [
          {
            id: "one",
            name: "A",
            handle: "a",
            role: "x".repeat(1000),
            can_message: true,
            token: "secret",
          },
          { id: "../bad" },
        ],
      },
      channels: {
        channels: [{ id: "one", name: "general", url: "https://evil.example/", is_member: true }],
      },
      tasks: {
        tasks: [
          {
            task_id: "one",
            agent: { name: "A", secret: "token" },
            status: "done",
            message_url: "https://workspace.example/org/o/c/c",
            reply: { text: "private" },
          },
        ],
      },
    });
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0]?.role).toHaveLength(512);
    expect(result.channels[0]?.url).toBeNull();
    expect(result.tasks[0]?.url).toBe("https://workspace.example/org/o/c/c");
    expect(JSON.stringify(result)).not.toMatch(/secret|private|token/);
  });
  it("keeps message navigation without forwarding arbitrary query or fragment values", () => {
    const messageId = "11111111-2222-4333-8444-555555555555";
    const result = projectHostedWorkspaceOverview("https://workspace.example", {
      agents: {},
      channels: {
        channels: [{ id: "one", url: "https://workspace.example/org/o/c/c?token=secret#private" }],
      },
      tasks: {
        tasks: [
          {
            task_id: "one",
            message_url: `https://workspace.example/org/o/c/c?m=${messageId}&token=secret#private`,
          },
          { task_id: "two", message_url: "https://workspace.example/org/o/c/c?m=secret" },
        ],
      },
    });
    expect(result.channels[0]?.url).toBe("https://workspace.example/org/o/c/c");
    expect(result.tasks[0]?.url).toBe(`https://workspace.example/org/o/c/c?m=${messageId}`);
    expect(result.tasks[1]?.url).toBe("https://workspace.example/org/o/c/c");
    expect(JSON.stringify(result)).not.toMatch(/secret|private|token/);
  });
  it("uses structured results and rejects RPC/tool errors", () => {
    expect(
      hostedWorkspaceToolData({
        status: 200,
        sessionId: null,
        body: { kind: "json", value: { result: { structuredContent: { agents: [] } } } },
      }),
    ).toEqual({ agents: [] });
    expect(() =>
      hostedWorkspaceToolData({
        status: 200,
        sessionId: null,
        body: { kind: "json", value: { result: { isError: true } } },
      }),
    ).toThrow("Reconnect");
    expect(() =>
      hostedWorkspaceToolData({ status: 401, sessionId: null, body: { kind: "empty" } }),
    ).toThrow();
  });
});
