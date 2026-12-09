import { ProjectId, ThreadId, type HubConfigPatch, type HubProposal } from "@synara/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { Effect } from "effect";

import { ProjectAgentServiceError } from "../projectAgent/Errors.ts";
import { classifyHubChange, hubPatchChanges } from "../projectAgent/hubAdminPolicy.ts";
import type { ProjectAgentPrincipal } from "../projectAgent/principal.ts";
import type {
  ProjectAgentServiceShape,
  ProposeHubChangeInput,
} from "../projectAgent/Services/ProjectAgentService.ts";
import { makeProjectAgentTools } from "./projectAgentTools.ts";
import type { ToolContext } from "./toolRuntime.ts";

const stubService = {
  resolvePrincipalForThread: () => Effect.succeed({ kind: "coordinator" as const }),
  getOverview: () => Effect.succeed({ marker: "overview" }),
  getConfigView: () => Effect.succeed({ marker: "config" }),
} as unknown as ProjectAgentServiceShape;

const tools = makeProjectAgentTools({ projectAgent: stubService });
const byName = new Map(tools.map((tool) => [tool.definition.name, tool] as const));

describe("project agent tool surface", () => {
  it("keeps every pre-hubs tool name and capability unchanged", () => {
    const expected = [
      "synara_project_get_overview",
      "synara_project_list_tasks",
      "synara_project_read_document",
      "synara_project_write_document",
      "synara_project_report_result",
      "synara_project_context",
    ] as const;
    for (const name of expected) {
      expect(byName.has(name), `missing ${name}`).toBe(true);
    }
    expect(byName.get("synara_project_write_document")?.requiresActiveTurn).toBe(true);
    expect(byName.get("synara_project_report_result")?.requiresActiveTurn).toBe(true);
    expect(byName.get("synara_project_get_overview")?.requiredCapability).toBe("thread:read");
    expect(byName.get("synara_project_list_tasks")?.requiredCapability).toBe("thread:read");
    expect(byName.get("synara_project_read_document")?.requiredCapability).toBe("thread:read");
    expect(byName.get("synara_project_context")?.requiredCapability).toBe("thread:read");
    expect(byName.get("synara_project_write_document")?.requiredCapability).toBe("thread:write");
    expect(byName.get("synara_project_report_result")?.requiredCapability).toBe("thread:write");
  });

  it("adds the six hub tools with the right capabilities", () => {
    const expected: Record<string, { capability: string; activeTurn: boolean | undefined }> = {
      synara_project_remember: { capability: "thread:write", activeTurn: true },
      synara_project_forget: { capability: "thread:write", activeTurn: true },
      synara_project_link_repository: { capability: "thread:write", activeTurn: true },
      synara_project_library_list: { capability: "thread:read", activeTurn: undefined },
      synara_project_library_add: { capability: "thread:write", activeTurn: true },
      synara_project_list_threads: { capability: "thread:read", activeTurn: undefined },
    };
    for (const [name, { capability, activeTurn }] of Object.entries(expected)) {
      const tool = byName.get(name);
      expect(tool, `missing ${name}`).toBeDefined();
      expect(tool?.requiredCapability).toBe(capability);
      expect(tool?.requiresActiveTurn).toBe(activeTurn);
    }
    expect(tools.length).toBe(20);
  });

  it("declares the documented inputs for each new tool", () => {
    const required = (name: string) =>
      (
        (byName.get(name)?.definition.inputSchema as { required?: string[] } | undefined)
          ?.required ?? []
      )
        .slice()
        .sort();
    expect(required("synara_project_remember")).toEqual(["note", "projectId"]);
    expect(required("synara_project_forget")).toEqual(["path", "projectId"]);
    // Exactly one of linkedProjectId / workspacePath is enforced at runtime.
    expect(required("synara_project_link_repository")).toEqual(["projectId"]);
    expect(required("synara_project_library_list")).toEqual(["projectId"]);
    expect(required("synara_project_library_add")).toEqual(["projectId", "sourcePath"]);
    expect(required("synara_project_list_threads")).toEqual(["projectId"]);
  });

  it("rejects link_repository calls that pass both selectors or neither", async () => {
    const tool = byName.get("synara_project_link_repository");
    const context = {
      principal: { kind: "provider-session" as const },
      callerThreadId: "thread-1",
      callerThreadLabel: null,
      callerSessionKey: "session-1",
      callerProvider: "codex" as const,
      callerCapabilities: new Set(["thread:read", "thread:write"]),
      callerTurnId: "turn-1",
      assertCallerTurnActive: () => Effect.void,
      jsonRpcRequestId: 1,
    } as unknown as ToolContext;
    const run = (args: Record<string, unknown>) => tool!.handler(args, context);
    const both = await Effect.runPromise(
      run({ projectId: "p", linkedProjectId: "a", workspacePath: "/x" }),
    );
    expect(JSON.stringify(both)).toContain("exactly one");
    const neither = await Effect.runPromise(run({ projectId: "p" }));
    expect(JSON.stringify(neither)).toContain("exactly one");
  });

  it("enforces contract limits on tool inputs before reaching the service", async () => {
    const context = {
      principal: { kind: "provider-session" as const },
      callerThreadId: "thread-1",
      callerThreadLabel: null,
      callerSessionKey: "session-1",
      callerProvider: "codex" as const,
      callerCapabilities: new Set(["thread:read", "thread:write"]),
      callerTurnId: "turn-1",
      assertCallerTurnActive: () => Effect.void,
      jsonRpcRequestId: 1,
    } as unknown as ToolContext;

    // note > 4000 chars and title > 160 chars are contract violations.
    const remember = byName.get("synara_project_remember")!;
    const bigNote = await Effect.runPromise(
      remember.handler({ projectId: "p", note: "x".repeat(4_001) }, context),
    );
    expect(JSON.stringify(bigNote)).toContain("Invalid tool input");
    const bigTitle = await Effect.runPromise(
      remember.handler({ projectId: "p", note: "n", title: "t".repeat(161) }, context),
    );
    expect(JSON.stringify(bigTitle)).toContain("Invalid tool input");
    const missingProject = await Effect.runPromise(remember.handler({ note: "n" }, context));
    expect(JSON.stringify(missingProject)).toContain("Invalid tool input");

    // library_add paths are capped at 4096 chars.
    const libraryAdd = byName.get("synara_project_library_add")!;
    const longPath = await Effect.runPromise(
      libraryAdd.handler({ projectId: "p", sourcePath: "a".repeat(4_097) }, context),
    );
    expect(JSON.stringify(longPath)).toContain("Invalid tool input");

    // read_document rejects paths over the 512-char contract cap.
    const readDocument = byName.get("synara_project_read_document")!;
    const badPath = await Effect.runPromise(
      readDocument.handler({ projectId: "p", logicalPath: `${"x".repeat(513)}.md` }, context),
    );
    expect(JSON.stringify(badPath)).toContain("Invalid tool input");
  });

  it("serves synara_hub_list read-only and routes the config view", async () => {
    const hubList = byName.get("synara_hub_list");
    expect(hubList?.requiredCapability).toBe("thread:read");
    expect(hubList?.requiresActiveTurn).toBeUndefined();
    for (const tool of tools) {
      // Proposal tools get the 500-character budget of HMCP-12/13.
      const budget = tool.definition.name.startsWith("synara_hub_propose_") ? 500 : 400;
      expect(tool.definition.description.length, tool.definition.name).toBeLessThanOrEqual(budget);
    }
    const context = { callerThreadId: "thread-1" } as unknown as ToolContext;
    const overview = byName.get("synara_project_get_overview")!;
    const config = await Effect.runPromise(
      overview.handler({ projectId: "p", view: "config" }, context),
    );
    expect(JSON.stringify(config)).toContain("config");
    const plain = await Effect.runPromise(overview.handler({ projectId: "p" }, context));
    expect(JSON.stringify(plain)).toContain("overview");
  });

  it("serves synara_hub_propose_create as a turn-bound write that only proposes", async () => {
    const tool = byName.get("synara_hub_propose_create");
    expect(tool?.requiredCapability).toBe("thread:write");
    expect(tool?.requiresActiveTurn).toBe(true);
    expect(tool?.definition.description).toContain("Nothing is created until the owner accepts");
    expect(
      (tool?.definition.inputSchema as { required?: string[] }).required?.slice().sort(),
    ).toEqual(["requestId", "spec"]);

    const calls: unknown[] = [];
    const service = {
      ...stubService,
      proposeHubChange: (input: unknown) => {
        calls.push(input);
        return Effect.succeed({
          appliedFields: [],
          proposal: { proposalId: "hub-proposal-1", state: "pending" },
        });
      },
    } as unknown as ProjectAgentServiceShape;
    const proposeCreate = makeProjectAgentTools({ projectAgent: service }).find(
      (entry) => entry.definition.name === "synara_hub_propose_create",
    )!;
    const spec = {
      name: "Hub",
      coordinatorTarget: { provider: "codex", instanceId: "codex", model: "gpt-5" },
    };

    // A spec over the contract limits never reaches the service.
    const tooMany = await Effect.runPromise(
      proposeCreate.handler({ requestId: "r", spec: { ...spec, maxConcurrentWorkers: 9 } }, {
        callerThreadId: "thread-1",
      } as unknown as ToolContext),
    );
    expect(JSON.stringify(tooMany)).toContain("Invalid tool input");
    const noRequestId = await Effect.runPromise(
      proposeCreate.handler({ spec }, { callerThreadId: "thread-1" } as unknown as ToolContext),
    );
    expect(JSON.stringify(noRequestId)).toContain("Invalid tool input");
    expect(calls).toHaveLength(0);

    // Remote peers are flagged so the policy never applies their change directly.
    const remote = await Effect.runPromise(
      proposeCreate.handler({ requestId: "r", spec }, {
        callerThreadId: "thread-1",
        remoteCaller: {},
      } as unknown as ToolContext),
    );
    expect(JSON.parse((remote.content[0] as { text: string }).text)).toEqual({
      proposalId: "hub-proposal-1",
      state: "pending",
      message: "Review the hub proposal card in Synara.",
    });
    expect(calls).toEqual([
      expect.objectContaining({ kind: "create", requestId: "r", remoteCaller: true }),
    ]);
  });
  it("propose_move always needs approval", async () => {
    const tool = byName.get("synara_hub_propose_move");
    expect(tool?.requiredCapability).toBe("thread:write");
    expect(tool?.requiresActiveTurn).toBe(true);

    // Even the owner's own principal cannot apply a move directly; workers are refused.
    const hubA = ProjectId.makeUnsafe("hub-a");
    const thread = ThreadId.makeUnsafe("thread-1");
    const decide = (principal: Parameters<typeof classifyHubChange>[0]["principal"]) =>
      classifyHubChange({
        principal,
        targetProjectId: hubA,
        change: { kind: "move" },
        remoteCaller: false,
      });
    expect(decide({ kind: "user" })).toBe("needs-approval");
    expect(decide({ kind: "coordinator", threadId: thread, projectId: hubA })).toBe(
      "needs-approval",
    );
    expect(decide({ kind: "worker", threadId: thread, projectId: hubA, taskId: null })).toBe(
      "forbidden",
    );

    const calls: unknown[] = [];
    const service = {
      ...stubService,
      proposeHubChange: (input: unknown) => {
        calls.push(input);
        return Effect.succeed({
          appliedFields: [],
          proposal: { proposalId: "hub-proposal-1", state: "pending" },
        });
      },
    } as unknown as ProjectAgentServiceShape;
    const moveTool = makeProjectAgentTools({ projectAgent: service }).find(
      (entry) => entry.definition.name === "synara_hub_propose_move",
    )!;
    const context = { callerThreadId: "thread-1" } as unknown as ToolContext;
    const result = await Effect.runPromise(
      moveTool.handler(
        {
          requestId: "r1",
          kind: "work-item",
          workItemId: "work-1",
          fromProjectId: "hub-a",
          toProjectId: "hub-b",
        },
        context,
      ),
    );
    expect(JSON.stringify(result)).toContain("hub-proposal-1");
    expect(calls).toEqual([
      {
        kind: "move",
        requestId: "r1",
        callerThreadId: "thread-1",
        move: {
          kind: "work-item",
          workItemId: "work-1",
          fromProjectId: "hub-a",
          toProjectId: "hub-b",
        },
      },
    ]);
    const missing = await Effect.runPromise(
      moveTool.handler({ requestId: "r2", kind: "thread", toProjectId: "hub-b" }, context),
    );
    expect(JSON.stringify(missing)).toContain("Invalid tool input");
    expect(calls).toHaveLength(1);
  });
});

describe("synara_hub_propose_update", () => {
  const coordinator = {
    kind: "coordinator" as const,
    threadId: ThreadId.makeUnsafe("coord-thread"),
    projectId: ProjectId.makeUnsafe("hub-1"),
  };
  const currentRevision = 4;
  const calls: ProposeHubChangeInput[] = [];

  // Splits the patch with the real policy, like the service, so the tool's
  // input and output mapping is checked against real decisions.
  const proposeService = {
    resolvePrincipalForThread: () => Effect.succeed(coordinator),
    proposeHubChange: (input: ProposeHubChangeInput, principal: ProjectAgentPrincipal) =>
      Effect.gen(function* () {
        calls.push(input);
        if (input.kind !== "update") return yield* Effect.die("unexpected create");
        if (input.patch.expectedRevision !== currentRevision) {
          return yield* Effect.fail(
            new ProjectAgentServiceError({
              message: "Hub settings changed. Reload the hub config and retry.",
              code: "conflict",
            }),
          );
        }
        const decided = hubPatchChanges(input.patch).map(({ key, change }) => ({
          key,
          decision: classifyHubChange({
            principal,
            targetProjectId: input.projectId,
            change,
            remoteCaller: input.remoteCaller === true,
          }),
        }));
        const pending = decided.filter((unit) => unit.decision === "needs-approval");
        const payload = {
          ...Object.fromEntries(pending.map(({ key }) => [key, input.patch[key]])),
          expectedRevision: currentRevision,
        } as HubConfigPatch;
        return {
          appliedFields: decided.filter((unit) => unit.decision === "direct").map((u) => u.key),
          proposal:
            pending.length === 0
              ? null
              : ({
                  proposalId: "hub-proposal-1",
                  state: "pending",
                  kind: "update",
                  callerThreadId: coordinator.threadId,
                  targetProjectId: input.projectId,
                  createdAt: "2026-12-09T00:00:00.000Z",
                  payload,
                } as HubProposal),
        };
      }),
  } as unknown as ProjectAgentServiceShape;
  const tool = makeProjectAgentTools({ projectAgent: proposeService }).find(
    (entry) => entry.definition.name === "synara_hub_propose_update",
  )!;
  const context = { callerThreadId: "coord-thread" } as unknown as ToolContext;
  const run = async (args: Record<string, unknown>) =>
    JSON.parse(
      (
        (await Effect.runPromise(tool.handler(args, context))) as {
          content: ReadonlyArray<{ readonly text?: string }>;
        }
      ).content[0]!.text ?? "",
    ) as Record<string, unknown>;

  beforeEach(() => {
    calls.length = 0;
  });

  it("is a write tool that needs an active turn", () => {
    expect(tool.requiredCapability).toBe("thread:write");
    expect(tool.requiresActiveTurn).toBe(true);
    expect(tool.definition.description.length).toBeLessThanOrEqual(500);
    expect(tool.definition.description).toContain("Deleting a hub is not supported");
  });

  it("applies a cosmetic name change on the coordinator's own hub", async () => {
    const result = await run({
      requestId: "r1",
      projectId: "hub-1",
      expectedRevision: currentRevision,
      name: "Renamed",
    });
    expect(result).toMatchObject({ appliedFields: ["name"], pendingProposalId: null });
  });

  it("full-access worker default becomes a proposal", async () => {
    const result = await run({
      requestId: "r2",
      projectId: "hub-1",
      expectedRevision: currentRevision,
      name: "Renamed",
      workerDefaults: { runtimeMode: "full-access" },
    });
    expect(result).toMatchObject({
      appliedFields: ["name"],
      pendingProposalId: "hub-proposal-1",
      pendingFields: ["workerDefaults"],
      state: "pending",
    });
    expect(calls[0]).toMatchObject({
      kind: "update",
      requestId: "r2",
      projectId: "hub-1",
      remoteCaller: false,
      patch: { workerDefaults: { runtimeMode: "full-access" } },
    });
  });

  it("archive becomes a proposal", async () => {
    const result = await run({
      requestId: "r3",
      projectId: "hub-1",
      expectedRevision: currentRevision,
      lifecycle: "archive",
    });
    expect(result).toMatchObject({
      appliedFields: [],
      pendingProposalId: "hub-proposal-1",
      pendingFields: ["lifecycle"],
    });
  });

  it("stale expectedRevision is rejected", async () => {
    const result = await Effect.runPromise(
      tool.handler(
        { requestId: "r4", projectId: "hub-1", expectedRevision: 3, name: "Renamed" },
        context,
      ),
    );
    expect(JSON.stringify(result)).toContain("Reload the hub config");
    expect((result as { isError?: boolean }).isError).toBe(true);
  });

  it("refuses delete and unknown keys before reaching the service", async () => {
    const result = await Effect.runPromise(
      tool.handler(
        { requestId: "r5", projectId: "hub-1", expectedRevision: currentRevision, delete: true },
        context,
      ),
    );
    expect(JSON.stringify(result)).toContain("Invalid tool input");
    expect(calls).toHaveLength(0);
  });

  it("marks remote callers so nothing applies directly", async () => {
    const remote = { ...context, remoteCaller: {} } as unknown as ToolContext;
    const result = await Effect.runPromise(
      tool.handler(
        { requestId: "r6", projectId: "hub-1", expectedRevision: currentRevision, name: "N" },
        remote,
      ),
    );
    expect(calls[0]?.remoteCaller).toBe(true);
    expect(JSON.stringify(result)).toContain("hub-proposal-1");
  });
});

describe("hub messaging and direct hub tools", () => {
  it("routes send/read with the caller as sender and marks peers as remote", async () => {
    const sends: unknown[] = [];
    const reads: unknown[] = [];
    const service = {
      ...stubService,
      resolvePrincipalForThread: () =>
        Effect.succeed({
          kind: "worker",
          threadId: ThreadId.makeUnsafe("thread-1"),
          projectId: ProjectId.makeUnsafe("hub-1"),
          taskId: null,
        }),
      sendToCoordinator: (input: unknown) => {
        sends.push(input);
        return Effect.succeed({ messageId: "m" });
      },
      readCoordinator: (input: unknown) => {
        reads.push(input);
        return Effect.succeed({ state: "idle" });
      },
    } as unknown as ProjectAgentServiceShape;
    const entries = new Map(
      makeProjectAgentTools({ projectAgent: service }).map((tool) => [tool.definition.name, tool]),
    );
    const send = entries.get("synara_hub_send_message")!;
    const read = entries.get("synara_hub_read_coordinator")!;
    expect(send.requiredCapability).toBe("thread:write");
    expect(send.requiresActiveTurn).toBe(true);
    expect(read.requiredCapability).toBe("thread:read");
    const local = { callerThreadId: "thread-1" } as unknown as ToolContext;
    const remote = { callerThreadId: "thread-1", remoteCaller: {} } as unknown as ToolContext;
    await Effect.runPromise(send.handler({ projectId: "hub-1", text: "hi" }, local));
    await Effect.runPromise(
      send.handler({ projectId: "hub-1", text: "hi", mode: "steer", idempotencyKey: "k" }, remote),
    );
    const invalid = await Effect.runPromise(
      send.handler({ projectId: "hub-1", text: "hi", mode: "now" }, local),
    );
    expect(JSON.stringify(invalid)).toContain("Invalid tool input");
    expect(sends).toEqual([
      expect.objectContaining({ mode: "queue", sender: { kind: "agent" } }),
      expect.objectContaining({
        mode: "steer",
        idempotencyKey: "k",
        sender: { kind: "remote-agent" },
      }),
    ]);
    await Effect.runPromise(read.handler({ projectId: "hub-1", limit: 3 }, local));
    expect(reads).toEqual([expect.objectContaining({ projectId: "hub-1", limit: 3 })]);
  });

  it("applies synara_hub_create and synara_hub_update through applyHubChange", async () => {
    const calls: Array<{ kind: string }> = [];
    const service = {
      ...stubService,
      applyHubChange: (input: { kind: string }) => {
        calls.push(input);
        return Effect.succeed({ projectId: "hub-1", appliedFields: ["goal"], revision: 2 });
      },
    } as unknown as ProjectAgentServiceShape;
    const entries = new Map(
      makeProjectAgentTools({ projectAgent: service }).map((tool) => [tool.definition.name, tool]),
    );
    const context = { callerThreadId: "thread-1" } as unknown as ToolContext;
    await Effect.runPromise(
      entries
        .get("synara_hub_update")!
        .handler({ requestId: "r", projectId: "hub-1", expectedRevision: 1, goal: "g" }, context),
    );
    const withDelete = await Effect.runPromise(
      entries
        .get("synara_hub_update")!
        .handler(
          { requestId: "r", projectId: "hub-1", expectedRevision: 1, delete: true },
          context,
        ),
    );
    expect(JSON.stringify(withDelete)).toContain("Invalid tool input");
    await Effect.runPromise(
      entries.get("synara_hub_create")!.handler(
        {
          requestId: "c",
          spec: {
            name: "Hub",
            coordinatorTarget: { provider: "codex", instanceId: "codex", model: "gpt-5" },
          },
        },
        context,
      ),
    );
    expect(calls).toEqual([
      {
        kind: "update",
        requestId: "r",
        projectId: "hub-1",
        patch: { goal: "g", expectedRevision: 1 },
      },
      expect.objectContaining({ kind: "create", requestId: "c" }),
    ]);
  });
});
