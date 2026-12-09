import type { HostedBotsTask } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { splitHostedAgentWork } from "./hostedBotsAgentDetail.logic";

const task = (
  id: string,
  agentId: string | null,
  status: HostedBotsTask["status"],
  updatedAt: string | null = null,
): HostedBotsTask => ({
  id,
  agentId,
  agentName: agentId ?? "",
  title: id,
  status,
  url: null,
  createdAt: null,
  updatedAt,
});

describe("splitHostedAgentWork", () => {
  it("keeps only the agent's tasks and splits them into needs you, now and recent", () => {
    const work = splitHostedAgentWork("ana", [
      task("approve", "ana", "waiting_approval"),
      task("reply", "ana", "waiting_input"),
      task("run", "ana", "still_running"),
      task("queued", "ana", "no_run"),
      task("odd", "ana", "unknown"),
      task("ok", "ana", "done", "2026-12-01T10:00:00.000Z"),
      task("bad", "ana", "failed", "2026-12-02T10:00:00.000Z"),
      task("stop", "ana", "canceled"),
      task("other", "bia", "still_running"),
      task("orphan", null, "waiting_input"),
    ]);
    expect(work.needsYou.map((t) => t.id)).toEqual(["approve", "reply"]);
    expect(work.now.map((t) => t.id)).toEqual(["run", "queued", "odd"]);
    // Most recent first; untimed last.
    expect(work.recent.map((t) => t.id)).toEqual(["bad", "ok", "stop"]);
  });

  it("returns empty groups for an agent without tasks", () => {
    expect(splitHostedAgentWork("caio", [task("x", "ana", "done")])).toEqual({
      needsYou: [],
      now: [],
      recent: [],
    });
  });
});
