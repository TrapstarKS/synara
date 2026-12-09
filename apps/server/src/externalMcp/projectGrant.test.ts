import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { ToolInputError } from "../agentGateway/toolInput.ts";
import { resolveExternalProjectId } from "./projectGrant.ts";
import type { ExternalMcpVerifiedClient } from "./Services/ExternalMcpService.ts";

const client = {
  allowedProjectIds: new Set(["project-granted"]),
} as unknown as ExternalMcpVerifiedClient;
// Mirrors ExternalMcpService.assertProject: grant-only, existence never consulted.
const externalMcp = {
  assertProject: (c: ExternalMcpVerifiedClient, projectId: string) =>
    c.allowedProjectIds.has(projectId) ? Effect.void : Effect.fail(new Error(projectId) as never),
};

const resolve = (raw: unknown) =>
  Effect.runPromise(Effect.flip(resolveExternalProjectId(externalMcp, client, raw)));

describe("resolveExternalProjectId", () => {
  it("returns a granted project id", async () => {
    await expect(
      Effect.runPromise(resolveExternalProjectId(externalMcp, client, "project-granted")),
    ).resolves.toBe("project-granted");
  });

  it("gives the same generic error for ungranted and nonexistent projects", async () => {
    const ungranted = await resolve("project-other");
    const missing = await resolve("project-does-not-exist");
    expect(ungranted).toBeInstanceOf(ToolInputError);
    expect(missing).toBeInstanceOf(ToolInputError);
    expect(ungranted.message).toBe(missing.message);
    expect(ungranted.message).not.toContain("project-other");
  });

  it("rejects missing or blank ids as input errors", async () => {
    for (const raw of [undefined, "", "   ", 42]) {
      expect(await resolve(raw)).toBeInstanceOf(ToolInputError);
    }
  });
});
