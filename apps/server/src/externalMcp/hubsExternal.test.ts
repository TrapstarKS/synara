import type { ProjectAgentHubConfigView } from "@synara/contracts";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import { ProjectAgentServiceError } from "../projectAgent/Errors.ts";
import type { ExternalHubChangeInput } from "../projectAgent/Services/ProjectAgentService.ts";
import type { BotWriteGrantContext } from "./botGrants.ts";
import {
  EXTERNAL_HUB_WRITES_PER_MINUTE,
  type ExternalHubDependencies,
  makeExternalHubTools,
} from "./hubsExternal.ts";
import type { ExternalMcpVerifiedClient } from "./Services/ExternalMcpService.ts";

const client = (capabilities: ReadonlyArray<string>, integrationId = "integration-1") =>
  ({
    integration: { integrationId, name: "Bots" },
    allowedProjectIds: new Set(["hub-granted", "repo-granted"]),
    capabilities: new Set(capabilities),
  }) as unknown as ExternalMcpVerifiedClient;

const configView = (projectId: string): ProjectAgentHubConfigView =>
  ({
    projectId,
    name: "Commander",
    meta: {
      icon: null,
      coordinatorIcon: null,
      coordinatorColor: null,
      enabled: true,
      pausedAt: null,
      archivedAt: null,
    },
    coordinator: {
      threadId: "thread-coordinator",
      modelSelection: { provider: "codex", model: "gpt-5", instanceId: "codex" },
      providerOptions: { codex: { binaryPath: "/usr/local/bin/codex", homePath: "/Users/x" } },
      runtimeMode: "approval-required",
    },
    workers: {
      modelSelection: { provider: "codex", model: "gpt-5" },
      providerOptions: { codex: { homePath: "/Users/x/.codex" } },
      runtimeMode: "approval-required",
    },
    limits: { maxConcurrentWorkers: 2 },
    linkedProjectIds: ["repo-granted", "repo-hidden"],
    memory: { captureEnabled: true, autoMemoryEnabled: false },
    library: { managed: true, remoteConfigured: false, pushOnChange: false },
    routines: [],
    revision: 7,
  }) as unknown as ProjectAgentHubConfigView;

const applied: Array<ExternalHubChangeInput> = [];
let clock = 0;
let failNext: ProjectAgentServiceError | null = null;

const projectAgent: NonNullable<ExternalHubDependencies["projectAgent"]> = {
  listSummaries: () =>
    Effect.succeed({
      summaries: [
        { projectId: "hub-granted", configured: true, coordinatorName: "Commander" },
        { projectId: "hub-hidden", configured: true, coordinatorName: "Other" },
        {
          projectId: "repo-granted",
          configured: true,
          coordinatorName: "Archived",
          archivedAt: "2026-12-01T00:00:00.000Z",
        },
      ].map((summary) => ({
        coordinatorThreadId: null,
        coordinatorIcon: null,
        coordinatorColor: null,
        coordinatorStatus: "idle" as const,
        revision: 1,
        ...summary,
      })),
    } as never),
  getConfigView: (input) =>
    input.projectId === "hub-granted"
      ? Effect.succeed(configView(input.projectId))
      : Effect.fail(new ProjectAgentServiceError({ message: "nope", code: "unconfigured" })),
  applyExternalHubChange: (input) => {
    if (failNext) {
      const error = failNext;
      failNext = null;
      return Effect.fail(error);
    }
    applied.push(input);
    return Effect.succeed({
      projectId: (input.kind === "create" ? "hub-new" : input.projectId) as never,
      coordinatorThreadId: "thread-new" as never,
      revision: 8,
      appliedFields: input.kind === "create" ? ["create"] : ["name"],
    });
  },
};

const [list, read, create, update] = makeExternalHubTools({
  now: () => clock,
  externalMcp: {
    assertProject: (c, projectId) =>
      c.allowedProjectIds.has(projectId) ? Effect.void : Effect.fail(new Error("no") as never),
    assertTaskRead: (_c, threadId) =>
      threadId === "thread-mine" ? Effect.void : Effect.fail(new Error("no") as never),
  },
  projectAgent,
});

const call = async (
  tool: typeof list,
  args: Record<string, unknown>,
  capabilities: ReadonlyArray<string> = ["hubs:read"],
  options: { integrationId?: string; caller?: BotWriteGrantContext["caller"] } = {},
) => {
  const result = await Effect.runPromise(
    tool!.handler(args, {
      client: client(capabilities, options.integrationId),
      assertActive: () => Effect.void,
      ...(options.caller === undefined ? {} : { caller: options.caller }),
    }),
  );
  const [content] = result.content;
  if (content?.type !== "text") throw new Error("expected text content");
  return { isError: result.isError === true, text: content.text, body: JSON.parse(content.text) };
};

const WRITE = ["hubs:read", "hubs:write"];
const spec = {
  name: "Release hub",
  coordinatorTarget: { provider: "codex", model: "gpt-5" },
  linkedProjectIds: ["repo-granted"],
};

describe("external hub tools", () => {
  beforeEach(() => {
    applied.length = 0;
    clock += 120_000;
    failNext = null;
  });

  it("lists only configured, non-archived hubs inside the grant", async () => {
    const { isError, body } = await call(list, {});
    expect(isError).toBe(false);
    expect(body).toEqual({
      hubs: [{ projectId: "hub-granted", name: "Commander", status: "idle", paused: false }],
    });
  });

  it("refuses without hubs:read", async () => {
    const { isError, text } = await call(list, {}, ["projects:read"]);
    expect(isError).toBe(true);
    expect(text).toContain("capability_denied");
  });

  it("reads a compact config without disk paths, provider options or hidden links", async () => {
    const { isError, body, text } = await call(read, { projectId: "hub-granted" });
    expect(isError).toBe(false);
    expect(text).not.toContain("/Users");
    expect(text).not.toContain("binaryPath");
    expect(text).not.toContain("providerOptions");
    expect(body).toMatchObject({
      projectId: "hub-granted",
      coordinator: {
        threadId: "thread-coordinator",
        target: { provider: "codex", model: "gpt-5", instanceId: "codex" },
      },
      linkedProjectIds: ["repo-granted"],
      revision: 7,
    });
  });

  it("reads a hub outside the grant and a missing one the same way", async () => {
    const hidden = await call(read, { projectId: "hub-hidden" });
    const missing = await call(read, { projectId: "repo-granted" });
    expect(hidden.isError).toBe(true);
    expect(missing.isError).toBe(true);
    expect(hidden.text).toBe(missing.text);
  });

  it("creates a hub directly with a namespaced request id and the bot as actor", async () => {
    const caller = {
      agentId: "agent-radar",
      bindings: [{ projectId: "repo-granted", agentLabel: "Radar\nX", writeGrants: {} }],
    } as unknown as BotWriteGrantContext["caller"];
    const { isError, body } = await call(create, { requestId: "r1", spec }, WRITE, { caller });
    expect(isError).toBe(false);
    expect(body).toEqual({
      projectId: "hub-new",
      coordinatorThreadId: "thread-new",
      revision: 8,
      readable: false,
    });
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      kind: "create",
      actorLabel: '"RadarX" (agent agent-radar)',
    });
    expect(applied[0]!.requestId).toMatch(/^ext-hub-create:[0-9a-f]{40}$/);

    // Another integration with the same requestId gets a different hub.
    await call(create, { requestId: "r1", spec }, WRITE, { integrationId: "integration-2" });
    expect(applied[1]!.requestId).not.toBe(applied[0]!.requestId);
  });

  it("refuses a create without hubs:write, with an ungranted link or someone else's thread", async () => {
    expect((await call(create, { requestId: "r", spec }, ["hubs:read"])).text).toContain(
      "capability_denied",
    );
    const link = await call(
      create,
      { requestId: "r", spec: { ...spec, linkedProjectIds: ["repo-hidden"] } },
      WRITE,
    );
    expect(link.text).toContain("project_denied");
    const pickup = await call(
      create,
      { requestId: "r", spec: { ...spec, pickupThreadId: "thread-other" } },
      WRITE,
    );
    expect(pickup.text).toContain("task_denied");
    expect(
      (
        await call(
          create,
          { requestId: "r", spec: { ...spec, pickupThreadId: "thread-mine" } },
          WRITE,
        )
      ).isError,
    ).toBe(false);
    expect(applied).toHaveLength(1);
  });

  it("refuses provider options and needs runtime capabilities for local or full-access workers", async () => {
    const withWorkers = (workerDefaults: Record<string, unknown>) =>
      call(create, { requestId: "w", spec: { ...spec, workerDefaults } }, WRITE);
    expect(
      (await withWorkers({ providerOptions: { codex: { binaryPath: "/tmp/x" } } })).text,
    ).toContain("providerOptions");
    expect((await withWorkers({ runtimeMode: "full-access" })).text).toContain(
      "runtime:full-access",
    );
    expect((await withWorkers({ environment: "local" })).text).toContain("runtime:local");
    expect(applied).toHaveLength(0);
    const allowed = await call(
      create,
      { requestId: "w", spec: { ...spec, workerDefaults: { runtimeMode: "full-access" } } },
      [...WRITE, "runtime:full-access"],
    );
    expect(allowed.isError).toBe(false);
  });

  it("refuses unknown keys such as a delete flag", async () => {
    const result = await call(
      update,
      { requestId: "u", projectId: "hub-granted", expectedRevision: 7, delete: true },
      WRITE,
    );
    expect(result.text).toContain("invalid_arguments");
    expect(applied).toHaveLength(0);
  });

  it("updates a visible hub directly and passes service conflicts through", async () => {
    const ok = await call(
      update,
      { requestId: "u1", projectId: "hub-granted", expectedRevision: 7, name: "New" },
      WRITE,
    );
    expect(ok.body).toEqual({ projectId: "hub-granted", revision: 8, appliedFields: ["name"] });
    expect(applied[0]).toMatchObject({
      kind: "update",
      projectId: "hub-granted",
      patch: { name: "New", expectedRevision: 7 },
      actorLabel: '"Bots"',
    });

    failNext = new ProjectAgentServiceError({ message: "Hub settings changed.", code: "conflict" });
    const stale = await call(
      update,
      { requestId: "u2", projectId: "hub-granted", expectedRevision: 1, name: "Newer" },
      WRITE,
    );
    expect(stale.isError).toBe(true);
    expect(stale.text).toContain("hub_conflict");
  });

  it("does not touch a hub outside the grant", async () => {
    const result = await call(
      update,
      { requestId: "u", projectId: "hub-hidden", expectedRevision: 1, name: "x" },
      WRITE,
    );
    expect(result.text).toContain("hub_not_found");
    expect(applied).toHaveLength(0);
  });

  it("rate limits hub writes per integration", async () => {
    for (let index = 0; index < EXTERNAL_HUB_WRITES_PER_MINUTE; index += 1) {
      expect((await call(create, { requestId: `rl-${index}`, spec }, WRITE)).isError).toBe(false);
    }
    const limited = await call(create, { requestId: "rl-x", spec }, WRITE);
    expect(limited.text).toContain("rate_limited");
    const other = await call(create, { requestId: "rl-x", spec }, WRITE, {
      integrationId: "integration-3",
    });
    expect(other.isError).toBe(false);
  });
});
