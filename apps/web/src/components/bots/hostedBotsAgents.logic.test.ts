import type { HostedBotsTask, HostedBotsTaskStatus } from "@synara/contracts";
import { describe, expect, it } from "vitest";
import { deriveHostedAgentState, deriveHostedAgentStates } from "./hostedBotsAgents.logic";

let nextId = 0;
function task(agentId: string | null, status: HostedBotsTaskStatus): HostedBotsTask {
  nextId += 1;
  return {
    id: `task-${nextId}`,
    agentId,
    agentName: agentId ?? "",
    title: "Task",
    status,
    url: null,
    createdAt: null,
    updatedAt: null,
  };
}

describe("deriveHostedAgentState", () => {
  it("marks an agent with any waiting task as needing the owner, even while busy", () => {
    expect(
      deriveHostedAgentState("a", [task("a", "still_running"), task("a", "waiting_input")]),
    ).toBe("needsYou");
    expect(deriveHostedAgentState("a", [task("a", "waiting_approval")])).toBe("needsYou");
  });

  it("marks running work as busy", () => {
    expect(deriveHostedAgentState("a", [task("a", "done"), task("a", "still_running")])).toBe(
      "busy",
    );
  });

  it("leaves finished, queued and unknown work idle", () => {
    const statuses: HostedBotsTaskStatus[] = ["done", "failed", "canceled", "no_run", "unknown"];
    expect(
      deriveHostedAgentState(
        "a",
        statuses.map((status) => task("a", status)),
      ),
    ).toBe("idle");
    expect(deriveHostedAgentState("a", [])).toBe("idle");
  });

  it("ignores tasks of other agents and unassigned tasks", () => {
    expect(
      deriveHostedAgentState("a", [task("b", "waiting_input"), task(null, "still_running")]),
    ).toBe("idle");
  });
});

describe("deriveHostedAgentStates", () => {
  it("derives every agent from a mixed task list", () => {
    const agent = (id: string) => ({ id, name: id, handle: id, role: "", canMessage: true });
    const states = deriveHostedAgentStates(
      [agent("a"), agent("b"), agent("c")],
      [task("a", "waiting_approval"), task("b", "still_running"), task("c", "done")],
    );
    expect([...states]).toEqual([
      ["a", "needsYou"],
      ["b", "busy"],
      ["c", "idle"],
    ]);
  });
});
