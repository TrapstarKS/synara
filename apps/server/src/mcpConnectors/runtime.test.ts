import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AgentGatewayConnectorRegistration } from "../agentGateway/Services/AgentGatewayCredentials.ts";
import type { McpConnectorProxyResult } from "./proxy.ts";

const mocks = vi.hoisted(() => ({
  registered: vi.fn(),
  probe: vi.fn(),
  forward: vi.fn(),
  auth: vi.fn(),
  refreshAuthorization: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock("./proxy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy.ts")>()),
  probeMcpConnector: mocks.probe,
  forwardMcpConnectorRequest: mocks.forward,
}));

vi.mock("./oauth.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./oauth.ts")>()),
  loadMcpAuth: async () => ({
    auth: mocks.auth,
    refreshAuthorization: mocks.refreshAuthorization,
    selectResourceURL: async () => new URL("https://mcp.example.com/mcp"),
  }),
  revokeConnectorTokens: mocks.revoke,
}));

const {
  decodeConnectorsDocument,
  encodeConnectorsDocument,
  MCP_CONNECTORS_MAX_COUNT,
  McpConnectorFailure,
  McpConnectorRuntime,
} = await import("./runtime.ts");

class InvalidGrant extends Error {
  get errorCode() {
    return "invalid_grant";
  }
}

class TooManyRequests extends Error {
  get errorCode() {
    return "too_many_requests";
  }
}

const ok = (value: unknown): McpConnectorProxyResult => ({
  status: 200,
  sessionId: null,
  body: { kind: "json", value },
});
const unauthorized: McpConnectorProxyResult = {
  status: 401,
  sessionId: null,
  body: { kind: "empty" },
};
const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_tables" } };

function makeRuntime(
  initial: string | null = null,
  saveHook?: (document: string) => Promise<void>,
  hostedWorkspaceOrigin?: () => Promise<string | null | undefined>,
) {
  let saved = initial;
  let failSaves = false;
  let now = Date.parse("2026-10-14T10:00:00.000Z");
  const published: Array<ReadonlyArray<AgentGatewayConnectorRegistration>> = [];
  const warnings: string[] = [];
  const runtime = new McpConnectorRuntime({
    load: async () => saved,
    save: async (document) => {
      await saveHook?.(document);
      if (failSaves) throw new Error("disk full");
      saved = document;
    },
    redirectUrl: () => "http://127.0.0.1:4567/oauth/mcp/callback",
    publish: (registrations) => {
      published.push(registrations);
    },
    clientVersion: "1.0.4",
    logWarning: (message, fields) => {
      warnings.push(JSON.stringify({ message, fields }));
    },
    now: () => now,
    ...(hostedWorkspaceOrigin ? { hostedWorkspaceOrigin } : {}),
  });
  return {
    runtime,
    published,
    warnings,
    saved: () => saved,
    failSaves: (fail: boolean) => {
      failSaves = fail;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

/** Drives the mocked SDK through one sign-in and returns the issued state. */
function mockSignIn(tokens: Record<string, unknown>, resourceMetadata?: { resource: string }) {
  mocks.auth.mockImplementation(async (provider, options) => {
    if (options.authorizationCode === undefined) {
      provider.saveDiscoveryState({
        authorizationServerUrl: "https://auth.example.com",
        resourceMetadata,
        authorizationServerMetadata: { issuer: "https://auth.example.com" },
      });
      // The SDK registers a client only when none was provided.
      if (!(await provider.clientInformation())) {
        mocks.registered();
        provider.saveClientInformation({ client_id: "client-1" });
      }
      provider.saveCodeVerifier("verifier");
      provider.redirectToAuthorization(
        new URL(`https://auth.example.com/authorize?state=${await provider.state()}`),
      );
      return "REDIRECT";
    }
    if (options.authorizationCode !== "good-code") throw new Error("bad code");
    expect(provider.codeVerifier()).toBe("verifier");
    provider.saveTokens(tokens);
    return "AUTHORIZED";
  });
}

async function connectSupabase(
  harness: ReturnType<typeof makeRuntime>,
  resourceMetadata?: { resource: string },
) {
  mocks.probe.mockResolvedValue({ kind: "oauth", resourceMetadataUrl: undefined, scope: "read" });
  mockSignIn(
    {
      access_token: "access-1",
      token_type: "bearer",
      expires_in: 3600,
      refresh_token: "refresh-1",
    },
    resourceMetadata,
  );
  const started = await harness.runtime.connect({ presetId: "supabase" });
  const state = new URL(started.authorizationUrl!).searchParams.get("state")!;
  const outcome = await harness.runtime.completeAuthorization({
    state,
    code: "good-code",
    error: undefined,
    errorDescription: undefined,
  });
  expect(outcome).toEqual({ ok: true, name: "Supabase" });
  return harness.runtime.list()[0]!;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.revoke.mockResolvedValue(undefined);
});

describe("McpConnectorRuntime.connect", () => {
  it("reads only workspace metadata tools through the existing connector", async () => {
    const harness = makeRuntime();
    await harness.runtime.init();
    mocks.probe.mockResolvedValue({ kind: "open", serverName: "workspace" });
    await harness.runtime.connect({ url: "https://workspace.example/mcp", name: "Workspace" });
    const connector = harness.runtime.list()[0]!;
    mocks.forward.mockImplementation(async (request) => {
      const name = request.body.params.name;
      const data =
        name === "list_agents"
          ? { agents: [{ id: "agent-1", name: "Lodi", can_message: true, secret: "omit" }] }
          : name === "list_channels"
            ? { channels: [] }
            : { tasks: [] };
      return ok({ result: { structuredContent: data } });
    });
    await expect(harness.runtime.readHostedWorkspace(connector.connectorId)).resolves.toEqual({
      agents: [{ id: "agent-1", name: "Lodi", handle: "", role: "", canMessage: true }],
      channels: [],
      tasks: [],
    });
    expect(
      mocks.forward.mock.calls.map(([request]) => request.body.params.name).toSorted(),
    ).toEqual(["list_agents", "list_channels", "list_recent_tasks", "list_recent_tasks"]);
    expect(
      mocks.forward.mock.calls.every(([request]) => request.body.params.arguments.limit === 50),
    ).toBe(true);
    await expect(harness.runtime.readHostedWorkspace("missing")).rejects.toThrow(
      "connected workspace",
    );
  });

  it("keeps a rotated refresh token usable when the disk write fails", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    harness.advance(3_600_000);
    harness.failSaves(true);
    mocks.refreshAuthorization.mockResolvedValue({
      access_token: "rotated-access",
      refresh_token: "rotated-refresh",
      token_type: "bearer",
      expires_in: 3600,
    });
    mocks.forward.mockResolvedValue(ok({ tools: [] }));
    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });
    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });
    expect(mocks.refreshAuthorization).toHaveBeenCalledTimes(1);
    expect(
      mocks.forward.mock.calls.every(([request]) => request.accessToken === "rotated-access"),
    ).toBe(true);
    expect(harness.warnings).toContainEqual(
      expect.stringContaining("Could not save refreshed connector tokens."),
    );
  });

  it.each([false, true])(
    "does not expose or retain failed concurrent saves (both fail: %s)",
    async (bothFail) => {
      const firstSave = Promise.withResolvers<void>();
      let saves = 0;
      const harness = makeRuntime(null, async () => {
        saves += 1;
        if (saves === 1) await firstSave.promise;
        else if (bothFail) throw new Error("disk full");
      });
      mocks.probe.mockResolvedValue({ kind: "open" });
      const results = Promise.allSettled([
        harness.runtime.connect({ url: "https://first.example.com/mcp", name: "Failed" }),
        harness.runtime.connect({ url: "https://second.example.com/mcp", name: "Saved" }),
      ]);
      await vi.waitFor(() => expect(saves).toBeGreaterThan(0));
      const visibleWhileSaving = harness.runtime.list();
      firstSave.reject(new Error("disk full"));
      const outcomes = await results;
      expect(visibleWhileSaving).toEqual([]);
      expect(outcomes.map((result) => result.status)).toEqual([
        "rejected",
        bothFail ? "rejected" : "fulfilled",
      ]);
      expect(
        harness.runtime
          .list()
          .map((entry) => (entry.transport === "stdio" ? entry.command : entry.url)),
      ).toEqual(bothFail ? [] : ["https://second.example.com/mcp"]);
      expect(harness.published.flat().some((entry) => entry.name === "failed_connector")).toBe(
        false,
      );
      expect(
        JSON.parse(harness.saved() ?? '{"connectors":[]}').connectors.map(
          (entry: { url: string }) => entry.url,
        ),
      ).toEqual(bothFail ? [] : ["https://second.example.com/mcp"]);
    },
  );

  it("does not replace OAuth credentials when anonymous initialization succeeds on reconnect", async () => {
    const harness = makeRuntime();
    await connectSupabase(harness);
    mocks.probe.mockResolvedValue({ kind: "open" });
    const reconnect = await harness.runtime.connect({ presetId: "supabase" });
    expect(reconnect.authorizationUrl).not.toBeNull();
    expect(harness.runtime.list()[0]?.authKind).toBe("oauth");
    expect(JSON.parse(harness.saved()!).connectors[0].oauth.tokens.access_token).toBe("access-1");
  });

  it.each([false, true])(
    "keeps a disconnect authoritative over pending OAuth (exchange started: %s)",
    async (exchangeStarted) => {
      const harness = makeRuntime();
      const connector = await connectSupabase(harness);
      const reconnect = await harness.runtime.connect({ presetId: "supabase" });
      const state = new URL(reconnect.authorizationUrl!).searchParams.get("state")!;
      const exchange = Promise.withResolvers<void>();
      const originalAuth = mocks.auth.getMockImplementation()!;
      let exchanging = false;
      mocks.auth.mockImplementation(async (provider, options) => {
        exchanging = true;
        await exchange.promise;
        return originalAuth(provider, options);
      });
      const callback = () =>
        harness.runtime.completeAuthorization({
          state,
          code: "good-code",
          error: undefined,
          errorDescription: undefined,
        });
      const pending = exchangeStarted ? callback() : undefined;
      if (pending) await vi.waitFor(() => expect(exchanging).toBe(true));
      await harness.runtime.disconnect(connector.connectorId);
      exchange.resolve();
      const result = await (pending ?? callback());
      expect(result.ok).toBe(false);
      expect(harness.runtime.list()).toEqual([]);
      expect(JSON.parse(harness.saved()!).connectors).toEqual([]);
      expect(harness.published.at(-1)).toEqual([]);
    },
  );

  it("turns an anonymous connector's 401 into an MCP error instead of a gateway OAuth challenge", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    const { connector } = await harness.runtime.connect({ presetId: "huggingface" });
    mocks.forward.mockResolvedValue(unauthorized);
    const result = await harness.runtime.forward(connector!.connectorId, {
      method: "POST",
      body: call,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      kind: "json",
      value: { id: 1, error: { message: expect.stringContaining("reconnected") } },
    });
  });

  it("connects a server that needs no sign-in and publishes it", async () => {
    const harness = makeRuntime();
    await harness.runtime.init();
    mocks.probe.mockResolvedValue({ kind: "open" });

    const result = await harness.runtime.connect({ presetId: "huggingface" });

    expect(result.authorizationUrl).toBeNull();
    expect(result.connector).toMatchObject({
      presetId: "huggingface",
      name: "Hugging Face",
      serverName: "huggingface_connector",
      authKind: "none",
      status: "connected",
    });
    expect(harness.published.at(-1)).toEqual([
      { name: "huggingface_connector", connectorId: result.connector!.connectorId },
    ]);
    expect(JSON.parse(harness.saved()!).connectors).toHaveLength(1);
  });

  it("stores tokens only after the OAuth callback and keeps them out of the contract", async () => {
    const harness = makeRuntime();
    await harness.runtime.init();
    const connector = await connectSupabase(harness);

    expect(connector).toMatchObject({ serverName: "supabase_connector", authKind: "oauth" });
    expect(JSON.stringify(connector)).not.toContain("access-1");
    const stored = JSON.parse(harness.saved()!).connectors[0];
    expect(stored.oauth.tokens.refresh_token).toBe("refresh-1");
    expect(stored.oauth.resource).toBe("https://mcp.example.com/mcp");
    expect(stored.oauth.expiresAtMs).toBe(Date.parse("2026-10-14T11:00:00.000Z"));
    expect(mocks.auth.mock.calls[0]?.[1]).toMatchObject({
      serverUrl: "https://mcp.supabase.com/mcp",
      scope: "read",
    });
  });

  it("requests read scope for the hosted workspace connector", async () => {
    const harness = makeRuntime(null, undefined, async () => "https://workspace.example");
    await harness.runtime.init();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: "read write manage",
    });
    mocks.auth.mockImplementation(async (provider, options) => {
      const url = new URL("https://auth.example.com/authorize");
      url.searchParams.set("state", await provider.state());
      if (options.scope) url.searchParams.set("scope", options.scope);
      provider.redirectToAuthorization(url);
      return "REDIRECT";
    });

    const hosted = await harness.runtime.connect({ url: "https://workspace.example/mcp" });
    expect(new URL(hosted.authorizationUrl!).searchParams.get("scope")).toBe("read");

    // Other connectors keep the scope their server asks for.
    const other = await harness.runtime.connect({ url: "https://mcp.vendor.com/mcp" });
    expect(new URL(other.authorizationUrl!).searchParams.get("scope")).toBe("read write manage");
    const preset = await harness.runtime.connect({ presetId: "supabase" });
    expect(new URL(preset.authorizationUrl!).searchParams.get("scope")).toBe("read write manage");
  });

  it("stores a pathless resource indicator exactly as the SDK sent it", async () => {
    const harness = makeRuntime();
    await connectSupabase(harness, { resource: "https://mcp.example.com" });

    const stored = JSON.parse(harness.saved()!).connectors[0];
    expect(stored.oauth.resource).toBe("https://mcp.example.com");
  });

  it("explains vendors that refuse to register Synara", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mocks.auth.mockRejectedValue(new Error("HTTP 403: Forbidden"));
    await expect(harness.runtime.connect({ url: "https://mcp.vendor.com/mcp" })).rejects.toThrow(
      "vendor.com did not let Synara register as an app (HTTP 403).",
    );
  });

  it("validates the request before probing anything", async () => {
    const harness = makeRuntime();
    await expect(
      harness.runtime.connect({ presetId: "supabase", url: "https://mcp.supabase.com/mcp" }),
    ).rejects.toBeInstanceOf(McpConnectorFailure);
    await expect(harness.runtime.connect({ url: "http://insecure.example.com" })).rejects.toThrow(
      "HTTP is allowed only for loopback hosts",
    );
    expect(mocks.probe).not.toHaveBeenCalled();
  });

  it("maps a custom URL of a catalog server to its preset", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    const result = await harness.runtime.connect({ url: "https://huggingface.co/mcp#docs" });
    expect(result.connector).toMatchObject({ presetId: "huggingface", name: "Hugging Face" });
  });

  it("gives same-named custom servers distinct server names", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    const first = await harness.runtime.connect({ url: "https://a.example.com/mcp", name: "Docs" });
    const second = await harness.runtime.connect({
      url: "https://b.example.com/mcp",
      name: "Docs",
    });
    expect(first.connector?.serverName).toBe("docs_connector");
    expect(second.connector?.serverName).toBe("docs_2_connector");
  });
});

describe("McpConnectorRuntime hosted workspace reads", () => {
  async function connectWorkspace() {
    const harness = makeRuntime();
    await harness.runtime.init();
    mocks.probe.mockResolvedValue({ kind: "open", serverName: "workspace" });
    await harness.runtime.connect({ url: "https://workspace.example/mcp", name: "Workspace" });
    return { harness, connectorId: harness.runtime.list()[0]!.connectorId };
  }
  const messageId = (index: number) => `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

  it("refuses a write tool before anything is forwarded", async () => {
    const { harness, connectorId } = await connectWorkspace();
    await expect(
      harness.runtime.callHostedReadTool(connectorId, "send_to_agent", { agent_id: "a" }),
    ).rejects.toMatchObject({ name: "McpConnectorFailure", code: "hosted_tool_not_allowed" });
    await expect(
      harness.runtime.readHostedConversation({ connectorId, conversationId: "../channels" }),
    ).rejects.toMatchObject({ code: "hosted_invalid_id" });
    expect(mocks.forward).not.toHaveBeenCalled();
  });

  it("turns a timed-out read into a typed failure", async () => {
    const { harness, connectorId } = await connectWorkspace();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValue(AbortSignal.abort(new DOMException("timed out", "TimeoutError")));
    try {
      mocks.forward.mockResolvedValue(
        ok({ jsonrpc: "2.0", id: 1, error: { code: -32000, message: "did not answer in time" } }),
      );
      await expect(harness.runtime.listHostedWikiPages(connectorId)).rejects.toMatchObject({
        code: "hosted_read_timeout",
      });
      expect(timeout).toHaveBeenCalledWith(15_000);
      expect(mocks.forward.mock.calls[0]![0].signal.aborted).toBe(true);
    } finally {
      timeout.mockRestore();
    }
  });

  it("passes before when paging a conversation and projects the page", async () => {
    const { harness, connectorId } = await connectWorkspace();
    const conversationId = messageId(99);
    mocks.forward.mockResolvedValue(
      ok({
        result: {
          structuredContent: {
            messages: [
              {
                id: messageId(1),
                author: { kind: "person", name: "Ana" },
                sent_at: "2026-12-08T10:00:00.000Z",
                untrusted_text: "hi\u202e there",
                attachments: [],
              },
              {
                id: messageId(2),
                author: { kind: "agent", name: "Lodi" },
                sent_at: "2026-12-08T10:01:00.000Z",
                untrusted_text: "<script>x</script>",
              },
            ],
          },
        },
      }),
    );
    await expect(
      harness.runtime.readHostedConversation({ connectorId, conversationId, before: messageId(3) }),
    ).resolves.toEqual({
      untrusted: true,
      conversationId,
      messages: [
        {
          id: messageId(1),
          authorName: "Ana",
          authorKind: "human",
          text: "hi there",
          createdAt: "2026-12-08T10:00:00.000Z",
          untrusted: true,
        },
        {
          id: messageId(2),
          authorName: "Lodi",
          authorKind: "agent",
          text: "<script>x</script>",
          createdAt: "2026-12-08T10:01:00.000Z",
          untrusted: true,
        },
      ],
      nextBefore: null,
    });
    expect(mocks.forward.mock.calls[0]![0].body.params).toEqual({
      name: "read_conversation",
      arguments: { channel_id: conversationId, limit: 50, before: messageId(3) },
    });
  });

  it("offers the oldest message as the next before on a full page", async () => {
    const { harness, connectorId } = await connectWorkspace();
    const messages = Array.from({ length: 50 }, (_, index) => ({
      id: messageId(index + 1),
      author: { kind: "agent", name: "Lodi" },
      untrusted_text: `m${index}`,
    }));
    mocks.forward.mockResolvedValue(ok({ result: { structuredContent: { messages } } }));
    const page = await harness.runtime.readHostedConversation({
      connectorId,
      conversationId: messageId(99),
      scope: "task",
    });
    expect(page.nextBefore).toBe(messageId(1));
    expect(mocks.forward.mock.calls[0]![0].body.params.arguments).toEqual({
      task_id: messageId(99),
      limit: 50,
    });
  });

  it("projects wiki pages and keeps links on the workspace origin", async () => {
    const { harness, connectorId } = await connectWorkspace();
    mocks.forward.mockImplementation(async (request) =>
      request.body.params.name === "list_wiki_pages"
        ? ok({
            result: {
              structuredContent: {
                pages: [
                  {
                    id: "page-1",
                    slug: "notes",
                    title: "Notes",
                    url: "https://workspace.example/w/notes",
                    updated_at: "2026-12-08T10:00:00Z",
                  },
                  { id: "page-2", title: "Elsewhere", url: "https://evil.example/w/x" },
                ],
                next_cursor: null,
              },
            },
          })
        : ok({
            result: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    id: "page-1",
                    title: "Notes",
                    url: "/w/notes",
                    updated_at: "2026-12-08T10:00:00Z",
                    can_edit: true,
                    body: { untrusted_text: "# Notes\n\nbody" },
                  }),
                },
              ],
            },
          }),
    );
    await expect(harness.runtime.listHostedWikiPages(connectorId)).resolves.toEqual({
      untrusted: true,
      pages: [
        {
          id: "page-1",
          title: "Notes",
          updatedAt: "2026-12-08T10:00:00Z",
          url: "https://workspace.example/w/notes",
        },
        { id: "page-2", title: "Elsewhere", updatedAt: null, url: null },
      ],
    });
    await expect(
      harness.runtime.readHostedWikiPage({ connectorId, pageId: "page-1" }),
    ).resolves.toEqual({
      untrusted: true,
      id: "page-1",
      title: "Notes",
      body: "# Notes\n\nbody",
      updatedAt: "2026-12-08T10:00:00Z",
      url: "https://workspace.example/w/notes",
    });
    expect(mocks.forward.mock.calls.map(([request]) => request.body.params)).toEqual([
      { name: "list_wiki_pages", arguments: { limit: 50 } },
      { name: "read_wiki_page", arguments: { page: "page-1" } },
    ]);
  });
});

describe("McpConnectorRuntime with the user's own OAuth app", () => {
  it("does not mistake public Google discovery for an authorized account", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    await expect(harness.runtime.connect({ presetId: "gmail" })).rejects.toMatchObject({
      code: "mcp-connector-client-required",
    });
    expect(harness.runtime.list()).toEqual([]);
    expect(harness.saved()).toBeNull();
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("requires the Google web application's secret as well as its client ID", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    await expect(
      harness.runtime.connect({ presetId: "gmail", clientId: "google-web-client" }),
    ).rejects.toMatchObject({ code: "mcp-connector-client-required" });
    expect(harness.runtime.list()).toEqual([]);
    expect(harness.saved()).toBeNull();
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("asks for an app when the preset needs one", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    await expect(harness.runtime.connect({ presetId: "slack" })).rejects.toMatchObject({
      message: "Slack needs your own OAuth app. Enter its client ID and secret.",
      code: "mcp-connector-client-required",
    });
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  it("asks for an app when a custom server refuses dynamic registration", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mocks.auth.mockRejectedValue(
      new Error("Incompatible auth server: does not support dynamic client registration"),
    );
    await expect(
      harness.runtime.connect({ url: "https://mcp.vendor.com/mcp" }),
    ).rejects.toMatchObject({ code: "mcp-connector-client-required" });
  });

  it("signs in with the user's app instead of registering, and reuses it to reconnect", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mockSignIn({ access_token: "xoxp-1", token_type: "user" });

    const started = await harness.runtime.connect({
      presetId: "slack",
      clientId: "123.456",
      clientSecret: "shh",
    });
    await harness.runtime.completeAuthorization({
      state: new URL(started.authorizationUrl!).searchParams.get("state")!,
      code: "good-code",
      error: undefined,
      errorDescription: undefined,
    });

    expect(mocks.registered).not.toHaveBeenCalled();
    const stored = JSON.parse(harness.saved()!).connectors[0];
    expect(stored.oauth).toMatchObject({
      clientInformation: { client_id: "123.456", client_secret: "shh" },
      userClient: true,
    });

    // Reconnecting needs no credentials: the saved app is reused.
    await expect(harness.runtime.connect({ presetId: "slack" })).resolves.toMatchObject({
      connector: null,
    });
    expect(mocks.registered).not.toHaveBeenCalled();
  });
});

describe("McpConnectorRuntime paired proposal approvals", () => {
  it.each([
    {
      connectorUrl: "https://mcp.example.com/fixture?tenant=test",
      signInPage: "https://auth.example.com/authorize",
      resource: "https://mcp.example.com/fixture?tenant=test",
    },
    {
      connectorUrl: "http://127.0.0.1:4568/mcp",
      signInPage: "http://127.0.0.1:4568/authorize",
      resource: undefined,
    },
    {
      connectorUrl: "https://mcp.example.com/fixture?tenant=test",
      signInPage: "https://auth.example.com/authorize?tenant=test",
      resource: undefined,
    },
    {
      connectorUrl: "https://mcp.example.com/",
      signInPage: "https://127.0.0.2:4568/authorize",
      resource: undefined,
    },
  ])(
    "leaves an incompatible sign-in proposal available to the owner",
    async ({ connectorUrl, signInPage, resource }) => {
      const { runtime } = makeRuntime();
      mocks.probe.mockResolvedValue({ kind: "oauth" });
      let issuedState = "";
      mocks.auth.mockImplementation(async (provider) => {
        issuedState = await provider.state();
        const url = new URL(signInPage);
        url.searchParams.set("state", issuedState);
        if (resource) url.searchParams.set("resource", resource);
        provider.redirectToAuthorization(url);
        return "REDIRECT";
      });
      const proposal = await runtime.proposeAdd({ url: connectorUrl }, "thread-1");
      const approval = { proposalId: proposal.proposalId, resolution: "accepted" as const };
      await expect(runtime.resolveProposal(approval, { pairedDevice: true })).rejects.toMatchObject(
        {
          code: "mcp-connector-owner-approval-required",
        },
      );
      expect(runtime.listProposals()[0]?.state).toBe("pending");
      await expect(
        runtime.completeAuthorization({
          state: issuedState,
          code: undefined,
          error: "access_denied",
          errorDescription: undefined,
        }),
      ).resolves.toMatchObject({ ok: false, title: "This sign-in link expired" });

      const owner = await runtime.resolveProposal(approval);
      expect(owner.proposal.state).toBe("accepted");
      expect(new URL(owner.authorizationUrl!).origin).toBe(new URL(signInPage).origin);
      expect(new URL(owner.authorizationUrl!).searchParams.get("resource")).toBe(resource ?? null);
    },
  );
});

describe("McpConnectorRuntime.completeAuthorization", () => {
  it("rejects an unknown or reused state", async () => {
    const harness = makeRuntime();
    await connectSupabase(harness);
    const outcome = await harness.runtime.completeAuthorization({
      state: "forged",
      code: "good-code",
      error: undefined,
      errorDescription: undefined,
    });
    expect(outcome).toMatchObject({ ok: false, title: "This sign-in link expired" });
  });

  it("reports a denied authorization without saving anything", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mockSignIn({ access_token: "a", token_type: "bearer" });
    const started = await harness.runtime.connect({ presetId: "linear" });
    const outcome = await harness.runtime.completeAuthorization({
      state: new URL(started.authorizationUrl!).searchParams.get("state")!,
      code: undefined,
      error: "access_denied",
      errorDescription: "The user said no",
    });
    expect(outcome).toEqual({
      ok: false,
      title: "Linear was not connected",
      message: "Linear did not authorize Synara: The user said no",
    });
    expect(harness.runtime.list()).toEqual([]);
  });

  it("expires sign-ins after ten minutes", async () => {
    const harness = makeRuntime();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mockSignIn({ access_token: "a", token_type: "bearer" });
    const started = await harness.runtime.connect({ presetId: "linear" });
    harness.advance(10 * 60_000 + 1);
    const outcome = await harness.runtime.completeAuthorization({
      state: new URL(started.authorizationUrl!).searchParams.get("state")!,
      code: "good-code",
      error: undefined,
      errorDescription: undefined,
    });
    expect(outcome).toMatchObject({ ok: false, title: "This sign-in link expired" });
  });
});

describe("McpConnectorRuntime.forward", () => {
  it("refreshes once on 401 and retries with the new token", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValueOnce(unauthorized).mockResolvedValueOnce(ok({ fine: true }));
    mocks.refreshAuthorization.mockResolvedValue({
      access_token: "access-2",
      token_type: "bearer",
      expires_in: 3600,
    });

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: call,
    });

    expect(result).toEqual(ok({ fine: true }));
    expect(mocks.forward.mock.calls.map(([request]) => request.accessToken)).toEqual([
      "access-1",
      "access-2",
    ]);
    expect(mocks.refreshAuthorization.mock.calls[0]?.[1]).toMatchObject({
      refreshToken: "refresh-1",
      resource: "https://mcp.example.com/mcp",
    });
    // The refresh response omitted the refresh token; the old one is kept.
    expect(JSON.parse(harness.saved()!).connectors[0].oauth.tokens).toMatchObject({
      access_token: "access-2",
      issuer: "https://auth.example.com",
      refresh_token: "refresh-1",
    });
  });

  it("shares one refresh between concurrent calls with an expired token", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    harness.advance(2 * 60 * 60_000);
    const refresh = Promise.withResolvers<unknown>();
    mocks.refreshAuthorization.mockReturnValue(refresh.promise);
    mocks.forward.mockResolvedValue(ok({}));

    const calls = [
      harness.runtime.forward(connector.connectorId, { method: "POST", body: call }),
      harness.runtime.forward(connector.connectorId, { method: "POST", body: call }),
    ];
    await Promise.resolve();
    refresh.resolve({ access_token: "access-2", token_type: "bearer", refresh_token: "refresh-2" });
    await Promise.all(calls);

    expect(mocks.refreshAuthorization).toHaveBeenCalledTimes(1);
    expect(mocks.forward.mock.calls.map(([request]) => request.accessToken)).toEqual([
      "access-2",
      "access-2",
    ]);
  });

  it.each([false, true])(
    "reuses a rotated rejected token only while fresh (expired: %s)",
    async (expired) => {
      const harness = makeRuntime();
      const connector = await connectSupabase(harness);
      const staleReplies = [
        Promise.withResolvers<McpConnectorProxyResult>(),
        Promise.withResolvers<McpConnectorProxyResult>(),
      ];
      let staleCalls = 0;
      let replacementExpired = false;
      mocks.forward.mockImplementation(async (request: { accessToken?: string }) =>
        request.accessToken === "access-1"
          ? staleReplies[staleCalls++]!.promise
          : replacementExpired && request.accessToken === "access-2"
            ? unauthorized
            : ok({ token: request.accessToken }),
      );
      mocks.refreshAuthorization
        .mockResolvedValueOnce({
          access_token: "access-2",
          token_type: "bearer",
          expires_in: 120,
          refresh_token: "refresh-2",
        })
        .mockResolvedValue({
          access_token: "access-3",
          token_type: "bearer",
          expires_in: 3600,
          refresh_token: "refresh-3",
        });

      const first = harness.runtime.forward(connector.connectorId, { method: "POST", body: call });
      const second = harness.runtime.forward(connector.connectorId, { method: "POST", body: call });
      await vi.waitFor(() => expect(mocks.forward).toHaveBeenCalledTimes(2));
      // The first call's refresh finishes before the second call sees its 401.
      staleReplies[0]!.resolve(unauthorized);
      await expect(first).resolves.toEqual(ok({ token: "access-2" }));
      if (expired) {
        harness.advance(120_001);
        replacementExpired = true;
      }
      staleReplies[1]!.resolve(unauthorized);
      await expect(second).resolves.toEqual(ok({ token: expired ? "access-3" : "access-2" }));

      expect(mocks.refreshAuthorization).toHaveBeenCalledTimes(expired ? 2 : 1);
      if (expired)
        expect(mocks.refreshAuthorization.mock.calls[1]?.[1].refreshToken).toBe("refresh-2");
      expect(harness.runtime.list()[0]?.status).toBe("connected");
      expect(mocks.forward.mock.calls.map(([request]) => request.accessToken)).toEqual([
        "access-1",
        "access-1",
        "access-2",
        expired ? "access-3" : "access-2",
      ]);
    },
  );

  it.each([true, false])(
    "does not deliver after disconnect during refresh (expired: %s)",
    async (expired) => {
      const harness = makeRuntime();
      const connector = await connectSupabase(harness);
      if (expired) harness.advance(2 * 60 * 60_000);
      const refresh = Promise.withResolvers<unknown>();
      mocks.refreshAuthorization.mockReturnValue(refresh.promise);
      mocks.forward.mockResolvedValue(unauthorized);
      const forwarded = harness.runtime.forward(connector.connectorId, {
        method: "POST",
        body: call,
      });
      await vi.waitFor(() => expect(mocks.refreshAuthorization).toHaveBeenCalled());
      await harness.runtime.disconnect(connector.connectorId);
      refresh.resolve({
        access_token: "obsolete-access",
        token_type: "bearer",
        refresh_token: "obsolete-refresh",
      });
      await forwarded;
      expect(mocks.forward).toHaveBeenCalledTimes(expired ? 0 : 1);
      expect(harness.runtime.list()).toEqual([]);
    },
  );

  it.each([true, false])(
    "uses the reconnect credential instead of an old refresh (expired: %s)",
    async (expired) => {
      const harness = makeRuntime();
      const connector = await connectSupabase(harness);
      if (expired) harness.advance(2 * 60 * 60_000);
      const refresh = Promise.withResolvers<unknown>();
      mocks.refreshAuthorization.mockReturnValue(refresh.promise);
      mocks.forward
        .mockResolvedValueOnce(expired ? ok({}) : unauthorized)
        .mockResolvedValue(ok({}));
      const forwarded = harness.runtime.forward(connector.connectorId, {
        method: "POST",
        body: call,
      });
      await vi.waitFor(() => expect(mocks.refreshAuthorization).toHaveBeenCalled());
      mocks.probe.mockResolvedValue({
        kind: "oauth",
        resourceMetadataUrl: undefined,
        scope: "read",
      });
      mockSignIn({
        access_token: "reconnect-access",
        token_type: "bearer",
        expires_in: 3600,
        refresh_token: "reconnect-refresh",
      });
      const started = await harness.runtime.connect({ presetId: "supabase" });
      await harness.runtime.completeAuthorization({
        state: new URL(started.authorizationUrl!).searchParams.get("state")!,
        code: "good-code",
        error: undefined,
        errorDescription: undefined,
      });
      refresh.resolve({
        access_token: "obsolete-access",
        token_type: "bearer",
        refresh_token: "obsolete-refresh",
      });
      await forwarded;
      expect(mocks.forward.mock.calls.map(([request]) => request.accessToken)).toEqual(
        expired ? ["reconnect-access"] : ["access-1", "reconnect-access"],
      );
      expect(mocks.refreshAuthorization).toHaveBeenCalledTimes(1);
    },
  );

  it("marks the connector for reconnection when the grant is gone", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValue(unauthorized);
    mocks.refreshAuthorization.mockRejectedValue(new InvalidGrant("expired"));

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: call,
    });

    expect(result.body).toMatchObject({
      kind: "json",
      value: {
        id: 1,
        error: { message: expect.stringContaining("Supabase needs to be reconnected") },
      },
    });
    expect(harness.runtime.list()[0]?.status).toBe("needs-auth");
    expect(harness.published.at(-1)).toEqual([]);
    // Later calls fail fast without contacting the vendor.
    mocks.forward.mockClear();
    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });
    expect(mocks.forward).not.toHaveBeenCalled();
  });

  it("keeps the connector when the token endpoint rate-limits a refresh", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValue(unauthorized);
    mocks.refreshAuthorization.mockRejectedValue(new TooManyRequests("slow down"));

    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });

    expect(harness.runtime.list()[0]?.status).toBe("connected");
  });

  it("keeps a reconnect that finishes while an old refresh fails", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValue(unauthorized);
    let failRefresh!: (error: Error) => void;
    mocks.refreshAuthorization.mockReturnValue(
      new Promise((_, reject) => {
        failRefresh = reject;
      }),
    );
    const forwarded = harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: call,
    });
    await vi.waitFor(() => expect(mocks.refreshAuthorization).toHaveBeenCalled());

    // The user signs in again before the old refresh token is rejected.
    harness.advance(1_000);
    await connectSupabase(harness);
    failRefresh(new InvalidGrant("revoked"));
    await forwarded;

    expect(harness.runtime.list()[0]?.status).toBe("connected");
  });

  it("accepts notifications instead of answering 401 once sign-in is lost", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValue(unauthorized);
    mocks.refreshAuthorization.mockRejectedValue(new InvalidGrant("expired"));
    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });

    const notification = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: { jsonrpc: "2.0", method: "notifications/initialized" },
    });
    expect(notification).toEqual({ status: 202, sessionId: null, body: { kind: "empty" } });
    const request = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: call,
    });
    expect(request.status).toBe(200);
  });

  it("keeps the connector when a refresh fails for a transient reason", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValue(unauthorized);
    mocks.refreshAuthorization.mockRejectedValue(new Error("socket hang up"));

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      body: call,
    });

    expect(result.body).toMatchObject({
      value: {
        error: { message: "Synara could not refresh access to Supabase. Try again shortly." },
      },
    });
    expect(harness.runtime.list()[0]?.status).toBe("connected");
  });

  it("refuses a disconnected connector", async () => {
    const harness = makeRuntime();
    const result = await harness.runtime.forward("mcp_conn_missing", {
      method: "POST",
      body: call,
    });
    expect(result.body).toMatchObject({
      value: { error: { message: expect.stringContaining("disconnected") } },
    });
    expect(mocks.forward).not.toHaveBeenCalled();
  });
});

describe("McpConnectorRuntime persistence", () => {
  it("keeps a connector usable when its removal cannot be saved", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    harness.failSaves(true);

    await expect(harness.runtime.disconnect(connector.connectorId)).rejects.toThrow("disk full");

    expect(harness.runtime.list()).toEqual([connector]);
    expect(harness.published.at(-1)).toEqual([
      { name: "supabase_connector", connectorId: connector.connectorId },
    ]);
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it("does not move updatedAt on a background token refresh", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    harness.advance(2 * 60 * 60_000);
    mocks.refreshAuthorization.mockResolvedValue({
      access_token: "access-2",
      token_type: "bearer",
    });
    mocks.forward.mockResolvedValue(ok({}));

    await harness.runtime.forward(connector.connectorId, { method: "POST", body: call });

    expect(harness.runtime.list()[0]?.updatedAt).toBe(connector.updatedAt);
  });

  it("enforces the connector limit again when a sign-in returns", async () => {
    const full = {
      version: 1,
      connectors: Array.from({ length: MCP_CONNECTORS_MAX_COUNT - 1 }, (_, index) => ({
        connectorId: `c${index}`,
        presetId: null,
        name: `Server ${index}`,
        url: `https://s${index}.example.com/mcp`,
        serverName: `server_${index}_connector`,
        authKind: "none",
        status: "connected",
        createdAt: "2026-10-14T10:00:00.000Z",
        updatedAt: "2026-10-14T10:00:00.000Z",
        oauth: null,
      })),
    };
    const harness = makeRuntime(JSON.stringify(full));
    await harness.runtime.init();
    mocks.probe.mockResolvedValue({
      kind: "oauth",
      resourceMetadataUrl: undefined,
      scope: undefined,
    });
    mockSignIn({ access_token: "a", token_type: "bearer" });
    const first = await harness.runtime.connect({ presetId: "linear" });
    const second = await harness.runtime.connect({ presetId: "notion" });
    const finish = (started: { authorizationUrl: string | null }) =>
      harness.runtime.completeAuthorization({
        state: new URL(started.authorizationUrl!).searchParams.get("state")!,
        code: "good-code",
        error: undefined,
        errorDescription: undefined,
      });

    await expect(finish(first)).resolves.toMatchObject({ ok: true });
    await expect(finish(second)).resolves.toMatchObject({
      ok: false,
      message: `You can connect up to ${MCP_CONNECTORS_MAX_COUNT} connectors.`,
    });
    expect(harness.runtime.list()).toHaveLength(MCP_CONNECTORS_MAX_COUNT);
  });

  it("disconnects, unpublishes, and revokes the tokens", async () => {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);

    await expect(harness.runtime.disconnect(connector.connectorId)).resolves.toBe(true);

    expect(harness.runtime.list()).toEqual([]);
    expect(harness.published.at(-1)).toEqual([]);
    expect(mocks.revoke).toHaveBeenCalledWith(
      expect.objectContaining({ tokens: expect.objectContaining({ refresh_token: "refresh-1" }) }),
    );
    await expect(harness.runtime.disconnect(connector.connectorId)).resolves.toBe(false);
  });

  it("reloads what it saved and publishes it on start", async () => {
    const first = makeRuntime();
    const connector = await connectSupabase(first);
    const second = makeRuntime(first.saved());
    await second.runtime.init();
    expect(second.runtime.list()).toEqual([connector]);
    expect(second.published.at(-1)).toEqual([
      { name: "supabase_connector", connectorId: connector.connectorId },
    ]);
  });

  it("keeps private values out of warnings when a saved proposal cannot be decoded", async () => {
    const initial = JSON.stringify({
      version: 1,
      connectors: [],
      proposals: [{ proposal: {}, input: { env: { TOKEN: "private-proposal-value" } } }],
    });
    const h = makeRuntime(initial);
    await h.runtime.init();
    expect(h.runtime.list()).toEqual([]);
    expect(h.warnings).toHaveLength(1);
    expect(h.warnings.join("")).not.toContain("private-proposal-value");
    expect(h.saved()).toBe(initial);
  });

  it("starts empty when the saved document is unreadable, and never saves over it", async () => {
    const harness = makeRuntime(JSON.stringify({ version: 2, connectors: [] }));
    await harness.runtime.init();
    expect(harness.runtime.list()).toEqual([]);
    expect(harness.warnings).toHaveLength(1);

    mocks.probe.mockResolvedValue({ kind: "open" });
    await expect(harness.runtime.connect({ url: "https://open.example.com/mcp" })).rejects.toThrow(
      "could not read your saved connectors",
    );
    expect(harness.saved()).toBe(JSON.stringify({ version: 2, connectors: [] }));
    expect(harness.runtime.list()).toEqual([]);
  });

  it("writes unreadable entries back as they were", async () => {
    const future = { connectorId: "future", kind: "something-newer" };
    const harness = makeRuntime(JSON.stringify({ version: 1, connectors: [future] }));
    await harness.runtime.init();
    expect(harness.runtime.list()).toEqual([]);

    mocks.probe.mockResolvedValue({ kind: "open" });
    await harness.runtime.connect({ url: "https://open.example.com/mcp" });
    const saved = JSON.parse(harness.saved()!) as { connectors: unknown[] };
    expect(saved.connectors).toHaveLength(2);
    expect(saved.connectors).toContainEqual(future);
  });

  it("sets malformed entries aside but keeps valid ones", () => {
    const document = decodeConnectorsDocument(
      JSON.stringify({
        version: 1,
        connectors: [
          { connectorId: "x" },
          {
            connectorId: "c1",
            presetId: null,
            name: "Docs",
            url: "https://docs.example.com/mcp",
            serverName: "docs_connector",
            authKind: "oauth",
            status: "connected",
            createdAt: "2026-10-14T10:00:00.000Z",
            updatedAt: "2026-10-14T10:00:00.000Z",
            // An OAuth connector without tokens cannot be used.
            oauth: null,
          },
          {
            connectorId: "c2",
            presetId: null,
            name: "Open",
            url: "https://open.example.com/mcp",
            serverName: "open_connector",
            authKind: "none",
            status: "connected",
            createdAt: "2026-10-14T10:00:00.000Z",
            updatedAt: "2026-10-14T10:00:00.000Z",
            oauth: null,
          },
        ],
      }),
    );
    expect(document.connectors.map((connector) => connector.connectorId)).toEqual(["c2"]);
    expect(document.unreadable).toHaveLength(2);
    expect(
      (JSON.parse(encodeConnectorsDocument(document)) as { connectors: unknown[] }).connectors,
    ).toHaveLength(3);
  });
});

// Fixtures for the MRTR tests below (Google Docs' stateless confirmation shape).
const owner = "sagw_session_owner";
const initialize = (capabilities: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  id: 0,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities,
    clientInfo: { name: "c", version: "1" },
  },
});
const toolCall = {
  jsonrpc: "2.0",
  id: 5,
  method: "tools/call",
  params: { name: "read_doc", arguments: { documentId: "doc-1" } },
};
const needsElicitation = {
  status: 400,
  sessionId: null,
  body: {
    kind: "json" as const,
    value: {
      jsonrpc: "2.0",
      id: 5,
      error: {
        code: -32021,
        data: { requiredCapabilities: { elicitation: { form: {} } } },
        message: "This action requires user confirmation.",
      },
    },
  },
};
// Shape Google's Docs MCP server returns in stateless mode (2026-07-28).
const inputRequired = (id: unknown) =>
  ok({
    jsonrpc: "2.0",
    id,
    result: {
      _meta: { title: "Use this data?", isConfirmation: true },
      content: [],
      inputRequests: {
        approval_choice: {
          method: "elicitation/create",
          params: {
            mode: "form",
            message: 'This agent wants to read "AVS Update 2". Allow?',
            requestedSchema: {
              type: "object",
              properties: {
                approval_choice: {
                  type: "string",
                  enum: ["ALLOW_ONCE", "DENY_ONCE"],
                  enumNames: ["Allow once", "Don't allow"],
                },
              },
              required: ["approval_choice"],
            },
          },
        },
      },
      requestState: "opaque-state",
      resultType: "input_required",
    },
  });

describe("McpConnectorRuntime connector input (MRTR)", () => {
  // Tests below install persistent implementations; clearAllMocks keeps them.
  beforeEach(() => {
    mocks.forward.mockReset();
  });
  async function connected(capabilities: Record<string, unknown>) {
    const harness = makeRuntime();
    const connector = await connectSupabase(harness);
    mocks.forward.mockResolvedValueOnce(ok({ jsonrpc: "2.0", id: 0, result: {} }));
    await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      ownerToken: owner,
      body: initialize(capabilities),
    });
    mocks.forward.mockClear();
    return { harness, connector };
  }

  it("asks the session, then retries statelessly with the answer and request state", async () => {
    const { harness, connector } = await connected({ elicitation: { form: {}, url: {} } });
    mocks.forward
      .mockResolvedValueOnce(needsElicitation)
      .mockImplementationOnce(async (request) => inputRequired(request.body.id))
      .mockImplementationOnce(async (request) =>
        ok({
          jsonrpc: "2.0",
          id: request.body.id,
          result: { content: [{ type: "text", text: "doc body" }], resultType: "complete" },
        }),
      );
    const elicit = vi.fn(async () => ({
      action: "accept" as const,
      content: { approval_choice: "ALLOW_ONCE" },
    }));

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      ownerToken: owner,
      body: toolCall,
      sessionId: "client-session",
      elicit,
    });

    expect(result).toEqual(
      ok({ jsonrpc: "2.0", id: 5, result: { content: [{ type: "text", text: "doc body" }] } }),
    );
    expect(elicit).toHaveBeenCalledWith({
      mode: "form",
      message: 'This agent wants to read "AVS Update 2". Allow?',
      requestedSchema: expect.any(Object),
      _meta: {
        "anthropic/permissionDisplay": { displayName: "Supabase", title: "Use this data?" },
      },
    });
    const [, firstRound, retry] = mocks.forward.mock.calls.map(([request]) => request);
    expect(firstRound).toMatchObject({
      protocolVersion: "2026-07-28",
      sessionId: undefined,
      headers: { "mcp-method": "tools/call", "mcp-name": "read_doc" },
      body: {
        method: "tools/call",
        params: {
          name: "read_doc",
          arguments: { documentId: "doc-1" },
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } },
          },
        },
      },
    });
    expect(firstRound.body.params).not.toHaveProperty("inputResponses");
    expect(retry.body.id).not.toBe(firstRound.body.id);
    expect(retry.body.params).toMatchObject({
      inputResponses: {
        approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
      },
      requestState: "opaque-state",
    });
  });

  it("leaves the server's error alone when the session never declared elicitation", async () => {
    const { harness, connector } = await connected({});
    mocks.forward.mockResolvedValueOnce(needsElicitation);
    const elicit = vi.fn();

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      ownerToken: owner,
      body: toolCall,
      elicit,
    });

    expect(result).toEqual(needsElicitation);
    expect(elicit).not.toHaveBeenCalled();
    expect(mocks.forward).toHaveBeenCalledTimes(1);
  });

  it("keeps the first answer when the server refuses stateless mode", async () => {
    const { harness, connector } = await connected({ elicitation: {} });
    mocks.forward.mockResolvedValueOnce(needsElicitation).mockResolvedValueOnce(
      ok({
        jsonrpc: "2.0",
        id: 9,
        error: { code: -32600, message: "Unsupported protocol version" },
      }),
    );

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      ownerToken: owner,
      body: toolCall,
      elicit: vi.fn(),
    });

    expect(result).toEqual(needsElicitation);
  });

  it("stops a server that keeps asking", async () => {
    const { harness, connector } = await connected({ elicitation: { form: {} } });
    mocks.forward
      .mockResolvedValueOnce(needsElicitation)
      .mockImplementation(async (request) => inputRequired(request.body.id));
    const elicit = vi.fn(async () => ({ action: "decline" as const }));

    const result = await harness.runtime.forward(connector.connectorId, {
      method: "POST",
      ownerToken: owner,
      body: toolCall,
      elicit,
    });

    expect(result.body).toMatchObject({
      kind: "json",
      value: { id: 5, error: { message: "Supabase kept asking for more input." } },
    });
    expect(elicit).toHaveBeenCalledTimes(4);
  });
});

describe("McpConnectorRuntime connects from a paired device", () => {
  const url = "https://mcp.example.com/fixture?tenant=test";
  const signInWithResource = (resource?: string) =>
    mocks.auth.mockImplementation(async (provider) => {
      const page = new URL("https://auth.example.com/authorize");
      page.searchParams.set("state", await provider.state());
      if (resource) page.searchParams.set("resource", resource);
      provider.redirectToAuthorization(page);
      return "REDIRECT";
    });

  it("signs in to a URL the device typed, path and query included", async () => {
    const { runtime } = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "oauth" });
    signInWithResource(url);
    await expect(runtime.connect({ url }, { pairedDevice: true })).rejects.toMatchObject({
      code: "mcp-connector-owner-approval-required",
    });
    const started = await runtime.connect(
      { url },
      { pairedDevice: true, urlFromPairedDevice: true },
    );
    expect(new URL(started.authorizationUrl!).searchParams.get("resource")).toBe(url);
  });

  it("reconnects by id on the saved URL, which a paired device never learns", async () => {
    const { runtime } = makeRuntime();
    mocks.probe.mockResolvedValue({ kind: "open" });
    const { connector } = await runtime.connect({ url, name: "Fixture" });
    mocks.probe.mockResolvedValue({ kind: "oauth" });
    signInWithResource();

    await expect(
      runtime.reconnect(connector!.connectorId, {
        pairedDevice: true,
        urlFromPairedDevice: true,
      }),
    ).rejects.toMatchObject({ code: "mcp-connector-owner-approval-required" });
    const reconnected = await runtime.reconnect(connector!.connectorId);
    expect(reconnected.authorizationUrl).not.toBeNull();
    expect(mocks.auth).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ serverUrl: url }),
    );
    expect(runtime.list()).toHaveLength(1);
    await expect(runtime.reconnect("missing")).rejects.toThrow(
      "This connector is no longer connected.",
    );
  });
});
