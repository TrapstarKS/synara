import http from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, ThreadId, type ProjectAgentConfig } from "@synara/contracts";
import { Effect, Exit, Layer, Option, Scope } from "effect";
import { HttpRouter } from "effect/unstable/http";
import { describe, expect, it } from "vitest";

import {
  AgentGatewayCredentials,
  type AgentGatewayCredentialsShape,
} from "../agentGateway/Services/AgentGatewayCredentials.ts";
import { McpElicitationBridge, McpElicitationStream } from "./elicitation.ts";
import { mcpConnectorsRouteLayer, renderConnectorCallbackPage } from "./httpRoute.ts";
import type { McpConnectorForwardRequest } from "./runtime.ts";
import { McpConnectors, type McpConnectorsShape } from "./Services/McpConnectors.ts";
import {
  ProjectAgentService,
  type ProjectAgentServiceShape,
} from "../projectAgent/Services/ProjectAgentService.ts";
import {
  ProjectAgentRepository,
  type ProjectAgentRepositoryShape,
} from "../persistence/Services/ProjectAgentRepository.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../orchestration/Services/ProjectionSnapshotQuery.ts";

const VALID_TOKEN = "sagw_session_connector_route_test";

async function withConnectorServer(
  options: {
    readonly enabled: boolean;
    readonly cleanupFailed?: boolean;
    readonly connectorIds?: () => readonly string[] | null;
    readonly policyFails?: boolean;
  },
  run: (input: {
    readonly origin: string;
    readonly forwarded: ReadonlyArray<{ connectorId: string; request: McpConnectorForwardRequest }>;
    readonly callbacks: ReadonlyArray<Record<string, string | undefined>>;
  }) => Promise<void>,
): Promise<void> {
  const scope = await Effect.runPromise(Scope.make("sequential"));
  const forwarded: Array<{ connectorId: string; request: McpConnectorForwardRequest }> = [];
  const callbacks: Array<Record<string, string | undefined>> = [];
  let nodeServer: http.Server | null = null;
  try {
    const threadId = ThreadId.makeUnsafe("thread-connector-route-test");
    const credentials = {
      canUseConnector: (token: string, connectorId: string) =>
        token === VALID_TOKEN && connectorId === "mcp_conn_1",
      verifySession: (token: string) =>
        token === VALID_TOKEN
          ? {
              sessionKey: "session-connector-route-test",
              threadId,
              provider: "claudeAgent",
              issuedAt: 1,
              capabilities: new Set(),
            }
          : null,
    } as unknown as AgentGatewayCredentialsShape;
    const elicitations = new McpElicitationBridge();
    let elicitIds = 0;
    const connectors: McpConnectorsShape = {
      enabled: options.enabled,
      openElicitationStream: (ownerToken) =>
        new McpElicitationStream(elicitations, ownerToken, () => String(++elicitIds)),
      resolveElicitation: (ownerToken, message) => elicitations.resolve(ownerToken, message),
      list: () => Effect.succeed([]),
      readHostedWorkspace: () => Effect.die("unused"),
      readHostedBots: () => Effect.die("unused"),
      listProposals: () => Effect.succeed([]),
      proposeAdd: () => Effect.die("unused"),
      proposeRemove: () => Effect.die("unused"),
      resolveProposal: () => Effect.die("unused"),
      connect: () => Effect.die("unused"),
      reconnect: () => Effect.die("unused"),
      disconnect: () => Effect.succeed(false),
      setup: () => Effect.succeed({ redirectUrl: "http://127.0.0.1/oauth/mcp/callback" }),
      completeAuthorization: (query) => {
        callbacks.push(query);
        return Effect.succeed(
          query.code === "good"
            ? { ok: true as const, name: "<Acme>" }
            : { ok: false as const, title: "Nope", message: "It failed." },
        );
      },
      forward: (connectorId, request) => {
        forwarded.push({ connectorId, request });
        const body = request.body as { method?: string; id?: unknown } | undefined;
        if (body?.method === "tools/call" && request.elicit) {
          const elicit = request.elicit;
          return Effect.promise(async () => {
            const answer = await elicit({ message: "Allow?", requestedSchema: {} });
            return {
              status: 200,
              sessionId: null,
              body: {
                kind: "json" as const,
                value: { jsonrpc: "2.0", id: body.id, result: { answer } },
              },
            };
          });
        }
        if (request.method === "DELETE") {
          return Effect.succeed({
            status: 200,
            sessionId: null,
            body: options.cleanupFailed
              ? {
                  kind: "json" as const,
                  value: {
                    jsonrpc: "2.0",
                    id: null,
                    error: { code: -32603, message: "Cleanup failed." },
                  },
                }
              : { kind: "empty" as const },
          });
        }
        return Effect.succeed({
          status: 200,
          sessionId: "upstream-session",
          body: { kind: "json" as const, value: { jsonrpc: "2.0", id: 1, result: {} } },
        });
      },
    };

    await Effect.runPromise(
      Scope.provide(
        Effect.gen(function* () {
          const httpServer = yield* NodeHttpServer.make(
            () => {
              nodeServer = http.createServer();
              return nodeServer;
            },
            { port: 0, host: "127.0.0.1" },
          );
          const httpApp = yield* HttpRouter.toHttpEffect(mcpConnectorsRouteLayer);
          yield* httpServer.serve(httpApp);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.succeed(McpConnectors, connectors),
              Layer.succeed(AgentGatewayCredentials, credentials),
              Layer.succeed(ProjectAgentService, {
                resolvePrincipalForThread: () =>
                  options.policyFails
                    ? Effect.fail(new Error("Policy lookup failed"))
                    : Effect.succeed({
                        kind: "coordinator",
                        projectId: ProjectId.makeUnsafe("bot"),
                        threadId,
                      }),
              } as unknown as ProjectAgentServiceShape),
              Layer.succeed(ProjectAgentRepository, {
                getConfig: () =>
                  Effect.succeed(
                    Option.some({
                      connectorIds: options.connectorIds?.() ?? null,
                    } as ProjectAgentConfig),
                  ),
              } as unknown as ProjectAgentRepositoryShape),
              Layer.succeed(ProjectionSnapshotQuery, {} as ProjectionSnapshotQueryShape),
              NodeServices.layer,
            ),
          ),
        ),
        scope,
      ),
    );

    const address = (nodeServer as http.Server | null)?.address();
    if (!address || typeof address !== "object") {
      throw new Error("Expected connector test server to expose an address");
    }
    await run({ origin: `http://127.0.0.1:${address.port}`, forwarded, callbacks });
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
}

const call = { jsonrpc: "2.0", id: 1, method: "tools/list" };

async function readSseMessages(
  response: Response,
  onMessage: (message: Record<string, unknown>) => Promise<void> | void,
): Promise<void> {
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const frame = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const data = frame.split("\n").find((line) => line.startsWith("data: "));
      if (data) await onMessage(JSON.parse(data.slice(6)) as Record<string, unknown>);
    }
  }
}

describe("mcpConnectorsRouteLayer", () => {
  it("streams a connector's elicitation to the session and returns the answered result", async () => {
    await withConnectorServer({ enabled: true }, async ({ origin }) => {
      const post = (body: unknown) =>
        fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
          method: "POST",
          headers: { Authorization: `Bearer ${VALID_TOKEN}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        });
      const response = await post({ jsonrpc: "2.0", id: 7, method: "tools/call", params: {} });
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      const messages: Array<Record<string, unknown>> = [];
      await readSseMessages(response, async (message) => {
        messages.push(message);
        if (message.method === "elicitation/create") {
          const answer = await post({
            jsonrpc: "2.0",
            id: message.id,
            result: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
          });
          expect(answer.status).toBe(202);
        }
      });
      expect(messages).toEqual([
        {
          jsonrpc: "2.0",
          id: "synara-elicit-1",
          method: "elicitation/create",
          params: { message: "Allow?", requestedSchema: {} },
        },
        {
          jsonrpc: "2.0",
          id: 7,
          result: {
            answer: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } },
          },
        },
      ]);
    });
  });

  it("revokes a bot's connector immediately for existing HTTP and stdio proxy bearers", async () => {
    let connectorIds: readonly string[] | null = null;
    await withConnectorServer(
      { enabled: true, connectorIds: () => connectorIds },
      async ({ origin, forwarded }) => {
        const request = () =>
          fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
            method: "POST",
            headers: { Authorization: `Bearer ${VALID_TOKEN}` },
            body: JSON.stringify(call),
          });
        expect((await request()).status).toBe(200);
        connectorIds = [];
        expect((await request()).status).toBe(404);
        expect(forwarded).toHaveLength(1);
        connectorIds = ["mcp_conn_1"];
        expect((await request()).status).toBe(200);
      },
    );
  });

  it("does not forward when the bot policy cannot be read", async () => {
    await withConnectorServer(
      { enabled: true, policyFails: true },
      async ({ origin, forwarded }) => {
        const response = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
          method: "POST",
          headers: { Authorization: `Bearer ${VALID_TOKEN}` },
          body: JSON.stringify(call),
        });
        expect(response.status).toBe(404);
        expect(forwarded).toHaveLength(0);
      },
    );
  });
  it("answers 404 everywhere when connectors are disabled", async () => {
    await withConnectorServer({ enabled: false }, async ({ origin, forwarded, callbacks }) => {
      const post = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        body: JSON.stringify(call),
      });
      expect(post.status).toBe(404);
      const callback = await fetch(`${origin}/oauth/mcp/callback?state=s&code=good`);
      expect(callback.status).toBe(404);
      expect(forwarded).toHaveLength(0);
      expect(callbacks).toHaveLength(0);
    });
  });

  it("requires a live session bearer and forwards MCP session headers both ways", async () => {
    await withConnectorServer({ enabled: true }, async ({ origin, forwarded }) => {
      const unauthorized = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "POST",
        headers: { Authorization: "Bearer wrong" },
        body: JSON.stringify(call),
      });
      expect(unauthorized.status).toBe(401);
      expect(forwarded).toHaveLength(0);

      const response = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${VALID_TOKEN}`,
          "Content-Type": "application/json",
          "Mcp-Session-Id": "client-session",
          "Mcp-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify(call),
      });
      expect(response.status).toBe(200);
      expect(response.headers.get("mcp-session-id")).toBe("upstream-session");
      expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
      expect(forwarded).toEqual([
        {
          connectorId: "mcp_conn_1",
          request: {
            method: "POST",
            ownerToken: VALID_TOKEN,
            body: call,
            sessionId: "client-session",
            protocolVersion: "2025-06-18",
            elicit: expect.any(Function),
            signal: expect.any(AbortSignal),
          },
        },
      ]);
    });
  });

  it("refuses connectors the session was not given", async () => {
    await withConnectorServer({ enabled: true }, async ({ origin, forwarded }) => {
      const response = await fetch(`${origin}/mcp/connectors/mcp_conn_other`, {
        method: "POST",
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
        body: JSON.stringify(call),
      });
      expect(response.status).toBe(404);
      expect(forwarded).toHaveLength(0);
    });
  });

  it("offers no standalone stream and needs a session to end one", async () => {
    await withConnectorServer({ enabled: true }, async ({ origin, forwarded }) => {
      const get = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(get.status).toBe(405);
      const deleteWithoutSession = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${VALID_TOKEN}` },
      });
      expect(deleteWithoutSession.status).toBe(400);
      const deleted = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${VALID_TOKEN}`, "Mcp-Session-Id": "client-session" },
      });
      expect(deleted.status).toBe(204);
      expect(forwarded.map((entry) => entry.request.method)).toEqual(["DELETE"]);
    });
  });

  it("does not report process cleanup failure as a successful session close", async () => {
    await withConnectorServer({ enabled: true, cleanupFailed: true }, async ({ origin }) => {
      const response = await fetch(`${origin}/mcp/connectors/mcp_conn_1`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${VALID_TOKEN}`, "Mcp-Session-Id": "client-session" },
      });
      expect(response.status).toBe(502);
    });
  });

  it("renders the OAuth callback outcome as a locked-down page", async () => {
    await withConnectorServer({ enabled: true }, async ({ origin, callbacks }) => {
      const response = await fetch(
        `${origin}/oauth/mcp/callback?state=abc&code=good&error_description=ignored`,
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/html");
      expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(response.headers.get("cache-control")).toBe("no-store");
      const html = await response.text();
      expect(html).toContain("&lt;Acme&gt; is connected");
      expect(html).not.toContain("<Acme>");
      expect(callbacks).toEqual([
        { state: "abc", code: "good", error: undefined, errorDescription: "ignored" },
      ]);

      const failed = await fetch(`${origin}/oauth/mcp/callback?state=abc&error=access_denied`);
      expect(failed.status).toBe(400);
      expect(await failed.text()).toContain("It failed. You can close this tab.");
    });
  });
});

describe("renderConnectorCallbackPage", () => {
  it("escapes vendor-controlled text", () => {
    const html = renderConnectorCallbackPage({
      ok: false,
      title: "Bad",
      message: `<script>alert("x")</script>`,
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
  });
});
