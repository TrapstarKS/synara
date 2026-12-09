import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import type { ExternalMcpVerifiedClient } from "../externalMcp/Services/ExternalMcpService.ts";
import type { ProjectAgentServiceShape } from "../projectAgent/Services/ProjectAgentService.ts";
import { makeExternalProjectDocsTools } from "./projectDocs.ts";

const client = {
  allowedProjectIds: new Set(["project-granted"]),
} as unknown as ExternalMcpVerifiedClient;
const externalMcp = {
  assertProject: (c: ExternalMcpVerifiedClient, projectId: string) =>
    c.allowedProjectIds.has(projectId) ? Effect.void : Effect.fail(new Error("no") as never),
};
const entries = Array.from({ length: 5 }, (_, index) => ({
  name: `doc-${index}.md`,
  relativePath: `doc-${index}.md`,
  kind: "file" as const,
  sizeBytes: 1,
  modifiedAt: "2026-12-08T00:00:00.000Z",
}));
const content = "abcdefghij";
const projectAgent = {
  libraryList: () => Effect.succeed({ root: "/secret/disk/library", entries }),
  readDocument: () =>
    Effect.succeed({
      document: {
        logicalPath: "memory/notes.md",
        revision: 3,
        content,
        createdAt: "2026-12-08T00:00:00.000Z",
      },
    }),
} as unknown as Pick<ProjectAgentServiceShape, "libraryList" | "readDocument">;

const [listTool, readTool] = makeExternalProjectDocsTools({ externalMcp, projectAgent });

const call = async (tool: typeof listTool, args: Record<string, unknown>) => {
  const result = await Effect.runPromise(tool!.handler(args, { client }));
  const text = (result.content[0] as { text: string }).text;
  return { isError: result.isError === true, text };
};

describe("makeExternalProjectDocsTools", () => {
  it("requires library:read", () => {
    expect(listTool!.requiredCapability).toBe("library:read");
    expect(readTool!.requiredCapability).toBe("library:read");
  });

  it("refuses a project outside the grant", async () => {
    for (const tool of [listTool, readTool]) {
      const result = await call(tool, { projectId: "project-other", logicalPath: "a.md" });
      expect(result.isError).toBe(true);
      expect(result.text).not.toContain("project-other");
    }
  });

  it("pages the library by cursor without leaking the disk root", async () => {
    const first = await call(listTool, { projectId: "project-granted", limit: 2 });
    expect(first.text).not.toContain("/secret/disk");
    const page1 = JSON.parse(first.text);
    expect(page1.untrusted).toBe(true);
    expect(page1.entries.map((e: { name: string }) => e.name)).toEqual(["doc-0.md", "doc-1.md"]);

    const last = JSON.parse(
      (await call(listTool, { projectId: "project-granted", limit: 2, cursor: "4" })).text,
    );
    expect(last.entries.map((e: { name: string }) => e.name)).toEqual(["doc-4.md"]);
    expect(last.nextCursor).toBeNull();
    expect(page1.nextCursor).toBe("2");

    const bad = await call(listTool, { projectId: "project-granted", cursor: "x" });
    expect(bad.isError).toBe(true);
  });

  it("reads a document in bounded chunks", async () => {
    const chunk = JSON.parse(
      (
        await call(readTool, {
          projectId: "project-granted",
          logicalPath: "memory/notes.md",
          offsetChars: 2,
          maxChars: 3,
        })
      ).text,
    );
    expect(chunk).toMatchObject({
      untrusted: true,
      content: "cde",
      offsetChars: 2,
      totalChars: 10,
      truncated: true,
    });
    const over = await call(readTool, {
      projectId: "project-granted",
      logicalPath: "memory/notes.md",
      maxChars: 1_000_000,
    });
    expect(over.isError).toBe(true);
  });
});
