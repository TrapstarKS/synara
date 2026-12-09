import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { ExternalMcpCapability } from "@synara/contracts";
import { Effect, Option } from "effect";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DocPathBinding } from "../agentGateway/instructionFiles.ts";
import { makeExternalInstructionFileTool } from "./instructionFileExternal.ts";
import type { ExternalMcpVerifiedClient } from "./Services/ExternalMcpService.ts";

let baseDir: string;
let root: string;

beforeEach(() => {
  baseDir = fs.mkdtempSync(path.join(os.tmpdir(), "instruction-file-external-"));
  root = path.join(baseDir, "project");
  fs.mkdirSync(path.join(root, "notes"), { recursive: true });
  fs.writeFileSync(path.join(root, "AGENTS.md"), "rules");
  fs.writeFileSync(path.join(root, "notes", "log.md"), "log");
});

afterEach(() => {
  fs.rmSync(baseDir, { recursive: true, force: true });
});

const tool = () =>
  makeExternalInstructionFileTool({
    externalMcp: {
      assertProject: (client, projectId) =>
        client.allowedProjectIds.has(projectId) ? Effect.void : Effect.fail(new Error() as never),
    },
    snapshotQuery: {
      getProjectShellById: () => Effect.succeed(Option.some({ workspaceRoot: root } as never)),
    },
    deniedRoots: [path.join(baseDir, "home", ".claude")],
  });

const call = (
  args: Record<string, unknown>,
  capabilities: ReadonlyArray<ExternalMcpCapability> = ["instructions:read"],
  bindings: ReadonlyArray<DocPathBinding> = [],
) =>
  Effect.runPromise(
    tool().handler(args, {
      client: {
        capabilities: new Set(capabilities),
        allowedProjectIds: new Set(["project-granted"]),
      } as unknown as ExternalMcpVerifiedClient,
      caller: { bindings },
      assertActive: () => Effect.void,
    }),
  );

const json = (result: Awaited<ReturnType<typeof call>>) =>
  JSON.parse((result.content[0] as { text: string }).text);

describe("synara_read_instruction_file (external)", () => {
  it("requires instructions:read", async () => {
    const result = await call({ projectId: "project-granted", name: "AGENTS.md" }, [
      "projects:read",
    ]);
    expect(result.isError).toBe(true);
    expect(json(result).error.code).toBe("capability_denied");
  });

  it("reads a root file of a granted project as untrusted data", async () => {
    const result = await call({ projectId: "project-granted", name: "AGENTS.md" });
    expect(result.isError).not.toBe(true);
    expect(json(result)).toMatchObject({ untrusted: true, exists: true, content: "rules" });
    expect(JSON.stringify(json(result))).not.toContain(baseDir);
  });

  it("refuses an ungranted project and a path outside the binding docPaths", async () => {
    const ungranted = await call({ projectId: "project-other", name: "AGENTS.md" });
    expect(json(ungranted).error.code).toBe("invalid_arguments");
    const notAllowed = await call({ projectId: "project-granted", path: "notes/log.md" });
    expect(json(notAllowed).error.code).toBe("invalid_arguments");
  });

  it("reads a path from the caller's binding docPaths", async () => {
    const bindings = [
      { projectId: "project-granted", docPaths: ["notes/"] },
    ] as unknown as ReadonlyArray<DocPathBinding>;
    const result = await call({ projectId: "project-granted", path: "notes/log.md" }, undefined, [
      ...bindings,
    ]);
    expect(json(result)).toMatchObject({ untrusted: true, path: "notes/log.md", content: "log" });
  });
});
