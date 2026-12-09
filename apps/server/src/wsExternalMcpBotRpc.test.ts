// The bot binding and caller identity RPCs (BOT-96) are owner-only, reads included. These
// tests iterate the handler map, so a newly added method is covered by construction.
import { WS_METHODS, WsRpcError, type ExternalMcpBotBinding } from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { ExternalMcpError } from "./externalMcp/Services/ExternalMcpService";
import { provideWsConnectionSession } from "./wsConnectionSessions";
import {
  makeExternalMcpBotRpcHandlers,
  type ExternalMcpBotRpcHandlerDeps,
} from "./wsExternalMcpBotRpc";
import { requireOwnerRole } from "./wsOwnerOnly";

const FAKE_SECRET = "fake-caller-secret-for-tests-only-0123456789";

const BINDING = {
  bindingId: "binding-1",
  integrationId: "integration-1",
  callerOrg: "org-1",
  callerAgentId: "agent-1",
  agentLabel: "Radar",
  projectId: "project-1",
  capabilities: ["projects:read"],
  writeGrants: {
    tasks: { state: "off", expiresAt: null },
    interrupt: { state: "off", expiresAt: null },
    automations: { state: "off", expiresAt: null },
    memory: { state: "off", expiresAt: null },
  },
  runtimeCeiling: "approval-required",
  envCeiling: "worktree",
  defaults: {},
  threadTitleTemplate: "Bot {key}",
  docPaths: [],
  ownerNotes: "",
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
} as unknown as ExternalMcpBotBinding;

const { bindingId: _bindingId, createdAt: _createdAt, updatedAt: _updatedAt, ...UPSERT } = BINDING;

const SAMPLE_INPUTS: Record<string, unknown> = {
  [WS_METHODS.serverListExternalMcpBotBindings]: {},
  [WS_METHODS.serverUpsertExternalMcpBotBinding]: UPSERT,
  [WS_METHODS.serverRemoveExternalMcpBotBinding]: { bindingId: "binding-1" },
  [WS_METHODS.serverSetExternalMcpCallerIdentity]: {
    integrationId: "integration-1",
    required: true,
    issuer: "https://bots.example.test",
    audience: "synara",
    org: "org-1",
  },
  [WS_METHODS.serverRotateExternalMcpCallerSecret]: { integrationId: "integration-1" },
  [WS_METHODS.serverDisableExternalMcpCallerIdentity]: { integrationId: "integration-1" },
};

const CLIENT_SESSION = {
  role: "client" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "paired-client" },
};

const OWNER_SESSION = {
  role: "owner" as const,
  attachmentPrincipal: { ownerKind: "session" as const, ownerId: "owner" },
};

type Handler = (input?: unknown) => Effect.Effect<unknown, { message: string; code?: string }>;

function spyService(overrides: Partial<ExternalMcpBotRpcHandlerDeps["externalMcp"]> = {}) {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const record =
    <A>(method: string, result: A) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Effect.succeed(result);
    };
  const externalMcp = {
    listBotBindings: record("listBotBindings", [BINDING]),
    upsertBotBinding: record("upsertBotBinding", BINDING),
    removeBotBinding: record("removeBotBinding", true),
    setCallerIdentity: record("setCallerIdentity", {
      config: {
        required: true,
        issuer: "https://bots.example.test",
        audience: "synara",
        org: "org-1",
      },
      generatedSecret: FAKE_SECRET,
    }),
    rotateCallerSecret: record("rotateCallerSecret", { generatedSecret: FAKE_SECRET }),
    disableCallerIdentity: record("disableCallerIdentity", undefined),
    ...overrides,
  } as ExternalMcpBotRpcHandlerDeps["externalMcp"];
  return { externalMcp, calls: () => calls };
}

function handlersFor(externalMcp: ExternalMcpBotRpcHandlerDeps["externalMcp"]) {
  return makeExternalMcpBotRpcHandlers({
    externalMcp,
    requireOwner: requireOwnerRole,
  }) as unknown as Record<string, Handler>;
}

function handler(handlers: Record<string, Handler>, method: string): Handler {
  const found = handlers[method];
  if (!found) throw new Error(`no handler for ${method}`);
  return found;
}

describe("external MCP bot RPC owner boundary", () => {
  const methodNames = Object.keys(handlersFor(spyService().externalMcp));

  it("covers the six BOT-96 methods", () => {
    expect(methodNames.toSorted()).toEqual(
      [
        WS_METHODS.serverListExternalMcpBotBindings,
        WS_METHODS.serverUpsertExternalMcpBotBinding,
        WS_METHODS.serverRemoveExternalMcpBotBinding,
        WS_METHODS.serverSetExternalMcpCallerIdentity,
        WS_METHODS.serverRotateExternalMcpCallerSecret,
        WS_METHODS.serverDisableExternalMcpCallerIdentity,
      ].toSorted(),
    );
  });

  it.each(methodNames)("refuses a non-owner session on %s before the service", async (method) => {
    const { externalMcp, calls } = spyService();
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handler(handlersFor(externalMcp), method)(SAMPLE_INPUTS[method]).pipe(Effect.flip),
        CLIENT_SESSION,
      ),
    );
    expect(result.message).toMatch(/owner authorization/i);
    expect(calls()).toEqual([]);
  });

  it("refuses a connection with no registered session", async () => {
    const { externalMcp, calls } = spyService();
    const method = WS_METHODS.serverListExternalMcpBotBindings;
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handler(handlersFor(externalMcp), method)(SAMPLE_INPUTS[method]).pipe(Effect.flip),
        undefined,
      ),
    );
    expect(result.message).toMatch(/owner authorization/i);
    expect(calls()).toEqual([]);
  });

  it("refuses an owner session when the external MCP guard refuses the instance", async () => {
    const { externalMcp, calls } = spyService();
    const handlers = makeExternalMcpBotRpcHandlers({
      externalMcp,
      requireOwner: requireOwnerRole.pipe(
        Effect.andThen(
          Effect.fail(
            new WsRpcError({
              message: "External MCP management is available only on a loopback-only instance.",
            }),
          ),
        ),
      ),
    }) as unknown as Record<string, Handler>;
    const method = WS_METHODS.serverSetExternalMcpCallerIdentity;
    const result = await Effect.runPromise(
      provideWsConnectionSession(
        handler(handlers, method)(SAMPLE_INPUTS[method]).pipe(Effect.flip),
        OWNER_SESSION,
      ),
    );
    expect(result.message).toMatch(/loopback-only/);
    expect(calls()).toEqual([]);
  });
});

describe("external MCP bot RPCs for the owner", () => {
  const run = (handlers: Record<string, Handler>, method: string, input = SAMPLE_INPUTS[method]) =>
    Effect.runPromise(provideWsConnectionSession(handler(handlers, method)(input), OWNER_SESSION));

  it("lists bindings without any secret material", async () => {
    const { externalMcp, calls } = spyService();
    const handlers = handlersFor(externalMcp);
    await run(handlers, WS_METHODS.serverSetExternalMcpCallerIdentity);
    const listed = await run(handlers, WS_METHODS.serverListExternalMcpBotBindings, {
      integrationId: "integration-1",
    });

    expect(listed).toEqual([BINDING]);
    expect(JSON.stringify(listed)).not.toContain(FAKE_SECRET);
    expect(calls().at(-1)).toEqual({ method: "listBotBindings", args: ["integration-1"] });
  });

  it("returns a generated secret once, from set, and passes the identity without the id", async () => {
    const { externalMcp, calls } = spyService();
    const result = await run(
      handlersFor(externalMcp),
      WS_METHODS.serverSetExternalMcpCallerIdentity,
      {
        ...(SAMPLE_INPUTS[WS_METHODS.serverSetExternalMcpCallerIdentity] as object),
        secret: FAKE_SECRET,
      },
    );
    expect(result).toMatchObject({ generatedSecret: FAKE_SECRET });
    expect(calls()).toEqual([
      {
        method: "setCallerIdentity",
        args: [
          "integration-1",
          {
            required: true,
            issuer: "https://bots.example.test",
            audience: "synara",
            org: "org-1",
            secret: FAKE_SECRET,
          },
        ],
      },
    ]);
  });

  it("maps remove, rotate and disable to their results", async () => {
    const { externalMcp, calls } = spyService();
    const handlers = handlersFor(externalMcp);
    expect(await run(handlers, WS_METHODS.serverRemoveExternalMcpBotBinding)).toEqual({
      removed: true,
    });
    expect(await run(handlers, WS_METHODS.serverRotateExternalMcpCallerSecret)).toEqual({
      generatedSecret: FAKE_SECRET,
    });
    expect(await run(handlers, WS_METHODS.serverDisableExternalMcpCallerIdentity)).toEqual({
      disabled: true,
    });
    expect(calls().map(({ method, args }) => [method, ...args])).toEqual([
      ["removeBotBinding", "binding-1"],
      ["rotateCallerSecret", "integration-1", undefined],
      ["disableCallerIdentity", "integration-1"],
    ]);
  });

  it("keeps the service message and code but drops the cause", async () => {
    const { externalMcp } = spyService({
      rotateCallerSecret: () =>
        Effect.fail(
          new ExternalMcpError({
            code: "invalid_caller_secret",
            message: "The caller secret needs at least 32 characters.",
            status: 400,
            cause: { secret: FAKE_SECRET },
          }),
        ),
    });
    const error = await Effect.runPromise(
      provideWsConnectionSession(
        handler(
          handlersFor(externalMcp),
          WS_METHODS.serverRotateExternalMcpCallerSecret,
        )({
          integrationId: "integration-1",
          secret: FAKE_SECRET,
        }).pipe(Effect.flip),
        OWNER_SESSION,
      ),
    );
    expect(error).toMatchObject({
      message: "The caller secret needs at least 32 characters.",
      code: "invalid_caller_secret",
    });
    expect(JSON.stringify(error)).not.toContain(FAKE_SECRET);
  });
});
