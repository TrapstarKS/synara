import type { ProjectAgentHubConfigView } from "@synara/contracts";
import { Effect } from "effect";
import { beforeEach, describe, expect, it } from "vitest";

import { ProjectAgentServiceError } from "../projectAgent/Errors.ts";
import type { SendToCoordinatorInput } from "../projectAgent/hubCoordinatorMessaging.ts";
import type {
  ApplyHubChangeInput,
  ProjectAgentServiceShape,
} from "../projectAgent/Services/ProjectAgentService.ts";
import {
  EXTERNAL_HUB_MAX_INSTRUCTIONS_CHARS,
  EXTERNAL_HUB_WRITES_PER_MINUTE,
  type ExternalHubDependencies,
  type HubToolContext,
  makeExternalHubTools,
} from "./hubsExternal.ts";

type Caller = HubToolContext["caller"];
const ON = { state: "on", expiresAt: null } as const;
const binding = (projectId: string, extra: Record<string, unknown> = {}) => ({
  projectId,
  agentLabel: "Radar",
  capabilities: ["hubs:read", "hubs:write"],
  writeGrants: { hubs: ON },
  envCeiling: "worktree",
  runtimeCeiling: "approval-required",
  ...extra,
});
const botCaller = (...bindings: Array<ReturnType<typeof binding>>) =>
  ({ agentId: "agent-radar", bindings }) as unknown as Caller;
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

const applied: Array<ApplyHubChangeInput> = [];
// Every applyHubChange call, before any refusal, with the principal it got.
const applyCalls: Array<{
  readonly input: ApplyHubChangeInput;
  readonly principal: Parameters<ProjectAgentServiceShape["applyHubChange"]>[1];
}> = [];
const sent: Array<SendToCoordinatorInput> = [];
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
  applyHubChange: (input, principal) => {
    applyCalls.push({ input, principal });
    if (failNext) {
      const error = failNext;
      failNext = null;
      return Effect.fail(error);
    }
    applied.push(input);
    return Effect.succeed({
      projectId: (input.kind === "create" ? "hub-new" : input.projectId) as never,
      revision: 8,
      appliedFields: input.kind === "create" ? ["create"] : ["name"],
    });
  },
  sendToCoordinator: (input) => {
    sent.push(input);
    return Effect.succeed({
      projectId: input.projectId,
      coordinatorThreadId: "thread-coordinator" as never,
      messageId: "message-1",
      mode: input.mode,
      replayed: false,
    });
  },
};

const [list, read, create, update, send] = makeExternalHubTools({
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
  options: { integrationId?: string; caller?: Caller } = {},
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
    applyCalls.length = 0;
    sent.length = 0;
    // A day apart, so the per-minute and per-day windows start empty.
    clock += 24 * 60 * 60 * 1000 + 1;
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
    const caller = botCaller(binding("repo-granted", { agentLabel: "Radar\nX" }));
    const { isError, body } = await call(create, { requestId: "r1", spec }, WRITE, { caller });
    expect(isError).toBe(false);
    expect(body).toEqual({ projectId: "hub-new", revision: 8, readable: false });
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({
      kind: "create",
      origin: { kind: "bot", label: "agent agent-radar" },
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
      origin: {
        kind: "bot",
        label: "integration integration-1",
        runtimeCeiling: "approval-required",
        environmentCeiling: "worktree",
        allowedProjectIds: ["hub-granted", "repo-granted"],
      },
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
    const rename = (requestId: string, integrationId?: string) =>
      call(
        update,
        { requestId, projectId: "hub-granted", expectedRevision: 7, name: requestId },
        WRITE,
        integrationId === undefined ? {} : { integrationId },
      );
    for (let index = 0; index < EXTERNAL_HUB_WRITES_PER_MINUTE; index += 1) {
      expect((await rename(`rl-${index}`)).isError).toBe(false);
    }
    expect((await rename("rl-x")).text).toContain("rate_limited");
    expect((await rename("rl-x", "integration-3")).isError).toBe(false);
  });

  it("always passes the bot origin with the binding's limits, never the owner's scope", async () => {
    const bound = botCaller(
      binding("hub-granted", { runtimeCeiling: "full-access", envCeiling: "local" }),
      binding("repo-granted"),
      // No hubs grant: neither its project nor its ceilings count.
      binding("repo-other", { writeGrants: {}, runtimeCeiling: "full-access" }),
    );
    const caps = [...WRITE, "runtime:full-access", "runtime:local"];
    // Every write shape, bound and unbound, through both tools.
    const writes: Array<[typeof create, Record<string, unknown>, Caller | undefined]> = [
      [create, { requestId: "o1", spec }, bound],
      [create, { requestId: "o2", spec: { ...spec, linkedProjectIds: [] } }, bound],
      [
        update,
        { requestId: "o3", projectId: "hub-granted", expectedRevision: 7, name: "A" },
        bound,
      ],
      [
        update,
        {
          requestId: "o4",
          projectId: "hub-granted",
          expectedRevision: 7,
          linkedProjectIds: ["repo-granted"],
        },
        bound,
      ],
      [create, { requestId: "o5", spec }, undefined],
      [
        update,
        { requestId: "o6", projectId: "hub-granted", expectedRevision: 7, name: "B" },
        undefined,
      ],
    ];
    for (const [tool, args, caller] of writes) {
      clock += 61_000;
      const result = await call(tool, args, caps, caller === undefined ? {} : { caller });
      expect(result.isError, result.text).toBe(false);
    }
    expect(applyCalls).toHaveLength(writes.length);
    for (const { input, principal } of applyCalls) {
      expect(input.origin?.kind).toBe("bot");
      expect(principal).toEqual({ kind: "user" });
    }
    const origins = applyCalls.map(({ input }) => input.origin!);
    // create linked to repo-granted: that binding's (stricter) ceilings.
    expect(origins[0]).toEqual({
      kind: "bot",
      label: "agent agent-radar",
      runtimeCeiling: "approval-required",
      environmentCeiling: "worktree",
      allowedProjectIds: ["hub-granted", "repo-granted"],
    });
    // No links: the strictest of every usable binding.
    expect(origins[1]).toMatchObject({ runtimeCeiling: "approval-required" });
    // Editing hub-granted alone: its own binding's ceilings.
    expect(origins[2]).toMatchObject({
      runtimeCeiling: "full-access",
      environmentCeiling: "local",
    });
    // Adding repo-granted brings in its stricter ceilings.
    expect(origins[3]).toMatchObject({ runtimeCeiling: "approval-required" });
    // Unbound: the integration's runtime capabilities and grant.
    expect(origins[4]).toEqual({
      kind: "bot",
      label: "integration integration-1",
      runtimeCeiling: "full-access",
      environmentCeiling: "local",
      allowedProjectIds: ["hub-granted", "repo-granted"],
    });
    expect(origins[5]!.label).toBe("integration integration-1");
  });

  it("queues a bot message with a bot sender, never steering or speaking as the owner", async () => {
    const caller = botCaller(binding("hub-granted"));
    const result = await call(
      send,
      { projectId: "hub-granted", text: "Ship it", idempotencyKey: "k1" },
      WRITE,
      { caller },
    );
    expect(result.isError, result.text).toBe(false);
    expect(result.body).toMatchObject({ mode: "queue", replayed: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      projectId: "hub-granted",
      text: "Ship it",
      mode: "queue",
      sender: { kind: "bot", label: "agent agent-radar" },
    });
    expect(sent[0]!.idempotencyKey).toMatch(/^ext:[0-9a-f]{40}$/);
    // A steer request is not even accepted as input.
    expect(
      (await call(send, { projectId: "hub-granted", text: "x", mode: "steer" }, WRITE, { caller }))
        .text,
    ).toContain("invalid_arguments");
    // Needs the hubs grant on the hub's binding, hubs:write, and a visible hub.
    const off = botCaller(binding("hub-granted", { writeGrants: {} }));
    expect(
      (await call(send, { projectId: "hub-granted", text: "x" }, WRITE, { caller: off })).text,
    ).toContain("write_denied");
    expect(
      (await call(send, { projectId: "hub-granted", text: "x" }, ["hubs:read"])).text,
    ).toContain("capability_denied");
    expect((await call(send, { projectId: "hub-hidden", text: "x" }, WRITE)).text).toContain(
      "hub_not_found",
    );
    expect(sent).toHaveLength(1);
  });

  it("caps bot instructions below the document limit", async () => {
    const result = await call(
      create,
      {
        requestId: "long",
        spec: { ...spec, instructions: "x".repeat(EXTERNAL_HUB_MAX_INSTRUCTIONS_CHARS + 1) },
      },
      WRITE,
    );
    expect(result.text).toContain("invalid_arguments");
    expect(applied).toHaveLength(0);
  });

  it("needs the binding's hubs grant in each target project", async () => {
    const off = botCaller(binding("repo-granted", { writeGrants: {} }));
    expect((await call(create, { requestId: "g", spec }, WRITE, { caller: off })).text).toContain(
      "write_denied",
    );
    // A grant on another project's binding does not count.
    const elsewhere = botCaller(binding("hub-granted"));
    expect(
      (await call(create, { requestId: "g", spec }, WRITE, { caller: elsewhere })).text,
    ).toContain("write_denied");
    const expired = botCaller(
      binding("hub-granted", {
        writeGrants: { hubs: { state: "on", expiresAt: "2000-01-01T00:00:00.000Z" } },
      }),
    );
    const rename = { requestId: "g", projectId: "hub-granted", expectedRevision: 7, name: "N" };
    expect((await call(update, rename, WRITE, { caller: expired })).text).toContain("write_denied");
    // Linking a project needs the grant there too.
    const hubOnly = botCaller(binding("hub-granted"));
    expect(
      (
        await call(update, { ...rename, linkedProjectIds: ["repo-granted"] }, WRITE, {
          caller: hubOnly,
        })
      ).text,
    ).toContain("write_denied");
    expect(applied).toHaveLength(0);
    expect((await call(update, rename, WRITE, { caller: hubOnly })).isError).toBe(false);
  });

  it("keeps worker defaults within the project binding's ceilings", async () => {
    // The integration holds runtime:* but this project's binding is capped.
    const caps = [...WRITE, "runtime:full-access", "runtime:local"];
    const capped = botCaller(binding("repo-granted"));
    const withWorkers = (workerDefaults: Record<string, unknown>, caller: Caller) =>
      call(create, { requestId: "c", spec: { ...spec, workerDefaults } }, caps, { caller });
    expect((await withWorkers({ runtimeMode: "full-access" }, capped)).text).toContain(
      "runtime_denied",
    );
    expect((await withWorkers({ environment: "local" }, capped)).text).toContain("runtime_denied");
    expect(applied).toHaveLength(0);
    const open = botCaller(
      binding("repo-granted", { runtimeCeiling: "full-access", envCeiling: "local" }),
    );
    expect((await withWorkers({ runtimeMode: "full-access" }, open)).isError).toBe(false);
  });

  it("hides a mate hub from list, read, update and send, even inside the grant (BOTN-04)", async () => {
    const [mateList, mateRead, , mateUpdate, mateSend] = makeExternalHubTools({
      now: () => clock,
      externalMcp: {
        assertProject: (c, projectId) =>
          c.allowedProjectIds.has(projectId) ? Effect.void : Effect.fail(new Error("no") as never),
        assertTaskRead: () => Effect.void,
      },
      projectAgent: {
        ...projectAgent,
        listMateHubIds: () => Effect.succeed(new Set(["hub-granted"]) as never),
      },
    });
    expect((await call(mateList, {})).body).toEqual({ hubs: [] });
    const hiddenMate = await call(mateRead, { projectId: "hub-granted" });
    const outsideGrant = await call(read, { projectId: "hub-hidden" });
    expect(hiddenMate.isError).toBe(true);
    // A mate hub reads exactly like a hub outside the grant.
    expect(hiddenMate.text).toBe(outsideGrant.text);
    const change = await call(
      mateUpdate,
      { requestId: "m1", projectId: "hub-granted", expectedRevision: 7, name: "Hijack" },
      WRITE,
    );
    expect(change.text).toContain("hub_not_found");
    const message = await call(mateSend, { projectId: "hub-granted", text: "hi" }, WRITE);
    expect(message.text).toContain("hub_not_found");
    expect(applyCalls).toHaveLength(0);
    expect(sent).toHaveLength(0);

    // A server without Mates keeps every hub as before.
    expect((await call(list, {})).body.hubs).toHaveLength(1);
  });
});
