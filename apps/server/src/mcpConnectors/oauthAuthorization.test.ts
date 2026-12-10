// Exercises the connector's durable sign-in through the real MCP OAuth SDK.
// Only the vendor HTTP responses and MCP transport are substituted.
import { describe, expect, it, vi } from "vitest";

const network = vi.hoisted(() => ({ request: vi.fn(), forward: vi.fn(), probe: vi.fn() }));
vi.mock("@synara/shared/outboundHttp", () => ({ outboundHttp: { request: network.request } }));
vi.mock("./proxy.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./proxy.ts")>()),
  probeMcpConnector: (...args: unknown[]) => network.probe(...args),
  forwardMcpConnectorRequest: network.forward,
}));

import { McpConnectorRuntime } from "./runtime";

describe("Vercel connector OAuth", () => {
  it("requests renewable access and refreshes the saved grant after a restart", async () => {
    network.probe.mockResolvedValue({ kind: "oauth", scope: "openid" });
    let saved: string | null = null;
    let now = Date.parse("2026-10-16T10:00:00Z");
    let registrationScope: unknown;
    const grants: string[] = [];
    network.request.mockImplementation(async ({ url, body }) => {
      const target = new URL(url);
      let response: unknown;
      if (target.hostname === "mcp.vercel.com") {
        response = {
          resource: "https://mcp.vercel.com/",
          authorization_servers: ["https://auth.example.test"],
          scopes_supported: ["openid"],
        };
      } else if (target.pathname.includes(".well-known")) {
        response = {
          issuer: "https://auth.example.test",
          authorization_endpoint: "https://auth.example.test/authorize",
          token_endpoint: "https://auth.example.test/token",
          registration_endpoint: "https://auth.example.test/register",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["openid", "offline_access"],
        };
      } else if (target.pathname === "/register") {
        const registration = JSON.parse(body);
        registrationScope = registration.scope;
        response = { ...registration, client_id: "fixture-client" };
      } else if (target.pathname === "/token") {
        const grant = new URLSearchParams(body).get("grant_type")!;
        grants.push(grant);
        response = {
          access_token: grant === "refresh_token" ? "fixture-renewed" : "fixture-access",
          token_type: "bearer",
          expires_in: 60,
          refresh_token: "fixture-refresh",
        };
      } else {
        throw new Error(`Unexpected fixture request: ${target.origin}${target.pathname}`);
      }
      return {
        status: 200,
        headers: new Headers({ "Content-Type": "application/json" }),
        body: new TextEncoder().encode(JSON.stringify(response)),
      };
    });
    const makeRuntime = () =>
      new McpConnectorRuntime({
        load: async () => saved,
        save: async (value) => {
          saved = value;
        },
        redirectUrl: () => "http://127.0.0.1:3773/oauth/mcp/callback",
        publish: () => {},
        clientVersion: "1.0.6",
        logWarning: () => {},
        now: () => now,
      });
    const runtime = makeRuntime();
    const proposal = await runtime.proposeAdd({ presetId: "vercel" }, "thread-1");
    const started = await runtime.resolveProposal(
      { proposalId: proposal.proposalId, resolution: "accepted" },
      { pairedDevice: true },
    );
    const authorization = new URL(started.authorizationUrl!);
    expect(authorization.searchParams.get("scope")).toBe("openid offline_access");
    expect(registrationScope).toBe("openid offline_access");
    expect(
      await runtime.completeAuthorization({
        state: authorization.searchParams.get("state")!,
        code: "fixture-code",
        error: undefined,
        errorDescription: undefined,
      }),
    ).toEqual({ ok: true, name: "Vercel" });

    now += 120_000;
    const restarted = makeRuntime();
    await restarted.init();
    network.forward.mockResolvedValue({
      status: 200,
      sessionId: null,
      body: { kind: "json", value: { jsonrpc: "2.0", id: 1, result: { tools: [] } } },
    });
    const connector = restarted.list()[0]!;
    const result = await restarted.forward(connector.connectorId, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(result.status).toBe(200);
    expect(grants).toEqual(["authorization_code", "refresh_token"]);
    expect(network.forward.mock.calls[0]?.[0].accessToken).toBe("fixture-renewed");
    expect(restarted.list()[0]?.status).toBe("connected");
  });
});

describe("Google connector OAuth", () => {
  it("authenticates public discovery with bounded scopes and renewable access", async () => {
    network.probe.mockResolvedValue({ kind: "open" });
    let saved: string | null = null;
    const grants: string[] = [];
    let now = Date.parse("2026-11-15T10:00:00Z");
    network.request.mockImplementation(async ({ url, body }) => {
      const target = new URL(url);
      let response: unknown;
      if (target.hostname === "gmailmcp.googleapis.com") {
        response = {
          resource: "https://gmailmcp.googleapis.com/mcp/v1",
          authorization_servers: ["https://accounts.google.com"],
          scopes_supported: ["https://mail.google.com/"],
        };
      } else if (target.pathname.includes(".well-known")) {
        response = {
          issuer: "https://accounts.google.com",
          authorization_endpoint: "https://accounts.google.com/o/oauth2/v2/auth",
          token_endpoint: "https://oauth2.googleapis.com/token",
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["client_secret_post"],
        };
      } else if (target.hostname === "oauth2.googleapis.com") {
        const params = new URLSearchParams(body);
        grants.push(params.get("grant_type")!);
        expect(params.get("client_secret")).toBe("fixture-secret");
        response = {
          access_token: "fixture-access",
          token_type: "Bearer",
          expires_in: 60,
          refresh_token: "fixture-refresh",
        };
      } else throw new Error("Unexpected Google fixture request");
      return {
        status: 200,
        headers: new Headers({ "Content-Type": "application/json" }),
        body: new TextEncoder().encode(JSON.stringify(response)),
      };
    });
    const makeRuntime = () =>
      new McpConnectorRuntime({
        load: async () => saved,
        save: async (value) => {
          saved = value;
        },
        redirectUrl: () => "http://127.0.0.1:3773/oauth/mcp/callback",
        publish: () => {},
        clientVersion: "1.0.30",
        logWarning: () => {},
        now: () => now,
      });
    const runtime = makeRuntime();
    const started = await runtime.connect({
      presetId: "gmail",
      clientId: "fixture-client",
      clientSecret: "fixture-secret",
    });
    expect(started.connector).toBeNull();
    const authorization = new URL(started.authorizationUrl!);
    expect(authorization.origin).toBe("https://accounts.google.com");
    expect(authorization.searchParams.get("access_type")).toBe("offline");
    expect(authorization.searchParams.get("prompt")).toBe("consent");
    expect(authorization.searchParams.get("scope")).not.toContain("https://mail.google.com/");
    expect(authorization.searchParams.get("scope")).toBe(
      "https://www.googleapis.com/auth/gmail.modify",
    );
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    expect(
      await runtime.completeAuthorization({
        state: authorization.searchParams.get("state")!,
        code: "fixture-code",
        error: undefined,
        errorDescription: undefined,
      }),
    ).toEqual({ ok: true, name: "Gmail" });
    expect(
      await runtime.completeAuthorization({
        state: authorization.searchParams.get("state")!,
        code: "fixture-code",
        error: undefined,
        errorDescription: undefined,
      }),
    ).toMatchObject({ ok: false });
    now += 120_000;
    const restarted = makeRuntime();
    await restarted.init();
    network.forward.mockResolvedValue({
      status: 200,
      sessionId: null,
      body: { kind: "json", value: { jsonrpc: "2.0", id: 1, result: {} } },
    });
    await restarted.forward(restarted.list()[0]!.connectorId, {
      method: "POST",
      body: { jsonrpc: "2.0", id: 1, method: "tools/list" },
    });
    expect(grants).toEqual(["authorization_code", "refresh_token"]);
    expect(JSON.stringify(restarted.list())).not.toContain("fixture-secret");
  });
});
