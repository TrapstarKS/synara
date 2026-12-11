import type { McpConnectorPairedProposal } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { connectorProposalFromPaired } from "./McpConnectorProposalCard";

const base: McpConnectorPairedProposal = {
  proposalId: "p1",
  threadId: "t1",
  action: "add",
  state: "pending",
  name: "Supabase",
  presetId: "supabase",
  transport: "remote-http",
  origin: "https://mcp.supabase.com",
  authKind: "oauth",
  pairedApprovable: true,
};

describe("connectorProposalFromPaired", () => {
  it("keeps only the origin of an HTTP connector", () => {
    const { connector } = connectorProposalFromPaired(base);
    expect(connector).toMatchObject({ name: "Supabase", url: "https://mcp.supabase.com" });
  });

  it("never invents command details for a stdio connector", () => {
    const { connector } = connectorProposalFromPaired({
      ...base,
      transport: "stdio",
      origin: null,
      pairedApprovable: false,
    });
    expect(connector).toMatchObject({
      transport: "stdio",
      command: "hidden",
      args: [],
      envKeys: [],
    });
  });
});
