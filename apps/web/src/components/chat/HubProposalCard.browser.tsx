import "../../index.css";
import type { HubProposal, ProjectAgentListProposalsResult } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ list: vi.fn(), resolve: vi.fn() }));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    projectAgent: { listProposals: harness.list, resolveProposal: harness.resolve },
  }),
}));

import { HubProposalCard } from "./HubProposalCard";

const proposal = {
  proposalId: "hub-proposal-1",
  state: "pending",
  kind: "update",
  callerThreadId: "thread-1",
  targetProjectId: "hub-1",
  baseRevision: 2,
  createdAt: "2026-12-09T00:00:00.000Z",
  payload: { maxConcurrentWorkers: 6, expectedRevision: 2 },
} as unknown as HubProposal;
const diff = "Proposed by an agent\nHub change: configure limits\nmaxConcurrentWorkers: 6";

let mounted: { unmount(): void | Promise<void> } | null = null;

describe("HubProposalCard", () => {
  beforeEach(() => {
    harness.list.mockReset();
    harness.resolve.mockReset();
    harness.list.mockResolvedValue({
      proposals: [proposal],
      descriptions: { [proposal.proposalId]: diff },
    } as unknown as ProjectAgentListProposalsResult);
    harness.resolve.mockImplementation(async () => ({ ...proposal, state: "applied" }));
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
  });

  it("accepting a hub proposal resolves it once", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mounted = await render(
      <QueryClientProvider client={client}>
        <HubProposalCard proposalId={proposal.proposalId} />
      </QueryClientProvider>,
    );
    const card = page.getByRole("region", { name: "Hub proposal", exact: true });
    await expect.element(card.getByText("maxConcurrentWorkers: 6", { exact: false })).toBeVisible();

    harness.list.mockResolvedValue({ proposals: [], descriptions: {} });
    await card.getByRole("button", { name: "Accept", exact: true }).click();
    await expect.element(card.getByText("Accepted · applied", { exact: true })).toBeVisible();

    expect(harness.resolve).toHaveBeenCalledTimes(1);
    expect(harness.resolve).toHaveBeenCalledWith({
      proposalId: proposal.proposalId,
      resolution: "accepted",
    });
    expect(card.getByRole("button", { name: "Accept", exact: true }).query()).toBeNull();
    client.clear();
  });
});
