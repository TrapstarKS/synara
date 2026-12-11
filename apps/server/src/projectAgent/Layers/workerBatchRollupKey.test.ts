import { describe, expect, it } from "vitest";

import { workerBatchRollupKey } from "./ProjectAgentService.ts";

describe("workerBatchRollupKey", () => {
  it("keeps a partial roll-up inbox source id within the 256-char limit", () => {
    const batchId = `hub-work-batch:${"a".repeat(40)}`;
    const signature = Array.from({ length: 200 }, () => "needs-user").join("|");
    const key = workerBatchRollupKey({
      projectId: "project-1",
      batchId,
      partial: true,
      signature,
    });
    expect(key).toMatch(/^[0-9a-f]{64}$/u);
    expect(`worker-batch:${key}`.length).toBeLessThanOrEqual(256);
  });

  it("is deterministic and distinguishes partial signatures", () => {
    const base = { projectId: "project-1", batchId: "hub-work-batch:abc", partial: true };
    const first = workerBatchRollupKey({ ...base, signature: "completed|needs-user" });
    expect(workerBatchRollupKey({ ...base, signature: "completed|needs-user" })).toBe(first);
    expect(workerBatchRollupKey({ ...base, signature: "completed|completed" })).not.toBe(first);
  });
});
