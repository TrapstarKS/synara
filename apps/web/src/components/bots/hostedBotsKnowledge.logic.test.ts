import type { ExternalMcpIntegration } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { grantedKnowledgeProjects, instructionFilePath } from "./hostedBotsKnowledge.logic";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

const integration = (overrides: Partial<ExternalMcpIntegration>): ExternalMcpIntegration =>
  ({
    integrationId: "i-1",
    name: "Bots",
    audience: "synara-external-mcp",
    capabilities: ["memory:read", "instructions:read"],
    projectScope: "selected",
    allowedProjects: [],
    createdAt: "2026-12-01T00:00:00.000Z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    lastUsedAt: null,
    pairedAt: null,
    revokedAt: null,
    rateLimitPerMinute: 60,
    concurrencyLimit: 4,
    clientKind: "other",
    stdio: { command: "synara", args: [] },
    ...overrides,
  }) as ExternalMcpIntegration;

const projects = [
  { id: "p-a", name: "A", cwd: "/work/a" },
  { id: "p-b", name: "B", cwd: "/work/b" },
  { id: "p-c", name: "C", cwd: "/work/c" },
];

const grant = (projectId: string) => ({ projectId, title: projectId }) as never;

describe("grantedKnowledgeProjects", () => {
  it("keeps only projects a live integration grants with the capability", () => {
    const result = grantedKnowledgeProjects(
      [
        integration({ allowedProjects: [grant("p-b")] }),
        integration({ allowedProjects: [grant("p-c")], capabilities: ["instructions:read"] }),
        integration({ allowedProjects: [grant("p-a")], revokedAt: "2026-12-02T00:00:00.000Z" }),
        integration({ allowedProjects: [grant("p-a")], expiresAt: "2026-12-08T00:00:00.000Z" }),
        integration({ allowedProjects: [grant("gone")] }),
      ],
      projects,
      "memory:read",
      NOW,
    );
    expect(result.map((project) => project.id)).toEqual(["p-b"]);
  });

  it("grants every project for an all-projects integration with the capability", () => {
    const all = integration({ projectScope: "all" });
    expect(grantedKnowledgeProjects([all], projects, "instructions:read", NOW)).toHaveLength(3);
    expect(
      grantedKnowledgeProjects(
        [integration({ projectScope: "all", capabilities: ["tasks:read"] as never })],
        projects,
        "instructions:read",
        NOW,
      ),
    ).toEqual([]);
  });

  it("grants nothing without integrations", () => {
    expect(grantedKnowledgeProjects([], projects, "memory:read", NOW)).toEqual([]);
  });
});

describe("instructionFilePath", () => {
  it("joins the file to the project root with the root's separator", () => {
    expect(instructionFilePath("/work/a", "AGENTS.md")).toBe("/work/a/AGENTS.md");
    expect(instructionFilePath("/work/a/", "CLAUDE.md")).toBe("/work/a/CLAUDE.md");
    expect(instructionFilePath("C:\\work\\a", "MEMORY.md")).toBe("C:\\work\\a\\MEMORY.md");
  });
});
