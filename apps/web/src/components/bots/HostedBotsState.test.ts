import { describe, expect, it } from "vitest";
import { resolveHostedBotsNotices, resolveHostedBotsScreenState } from "./HostedBotsState";

const overview = {
  untrusted: true as const,
  agents: [{ id: "lodi", name: "Lodi", handle: "lodi", role: "Helper", canMessage: true }],
  channels: [],
  tasks: [],
};
const empty = { ...overview, agents: [] };
const base = {
  connectorId: "bots",
  connectorStatus: "connected" as const,
  connectorsError: null,
  overviewError: null,
  overview,
};
const ORIGIN = "https://workspace.example";
const NOW = Date.parse("2026-12-09T00:00:00.000Z");

describe("resolveHostedBotsScreenState", () => {
  it("renders the overview when it has content", () => {
    expect(resolveHostedBotsScreenState(base)).toBeNull();
  });

  it("maps connector problems before reads", () => {
    const none = { ...base, connectorId: null, overview: undefined };
    expect(resolveHostedBotsScreenState({ ...none, connectorStatus: null })).toBe("noConnector");
    expect(resolveHostedBotsScreenState({ ...none, connectorStatus: "needs-auth" })).toBe(
      "oauthExpired",
    );
    expect(resolveHostedBotsScreenState({ ...none, connectorStatus: "unreachable" })).toBe(
      "connectorUnreachable",
    );
    expect(
      resolveHostedBotsScreenState({
        ...none,
        connectorStatus: null,
        connectorsError: { _tag: "WsRpcError", code: "mcp-connectors-unavailable" },
      }),
    ).toBe("connectorsUnavailable");
  });

  it("maps typed read errors and the empty overview", () => {
    expect(
      resolveHostedBotsScreenState({ ...base, overviewError: { code: "hosted_read_timeout" } }),
    ).toBe("readTimeout");
    expect(resolveHostedBotsScreenState({ ...base, overviewError: new Error("boom") })).toBe(
      "readError",
    );
    expect(resolveHostedBotsScreenState({ ...base, overview: empty })).toBe("empty");
  });
});

describe("resolveHostedBotsNotices", () => {
  const notices = (input: Partial<Parameters<typeof resolveHostedBotsNotices>[0]>) =>
    resolveHostedBotsNotices({
      gateError: null,
      integration: null,
      workspaceOrigin: ORIGIN,
      nowMs: NOW,
      ...input,
    });
  const integration = {
    status: "connected" as const,
    origin: ORIGIN,
    endpoint: "https://hub.example/mcp",
    integrationId: "mcp_int_test",
    expiresAt: "2027-01-01T00:00:00.000Z",
  };

  it("names the gate reason from the server code only", () => {
    expect(notices({ gateError: { code: "external-mcp-public-url" } })).toEqual(["gatePublicUrl"]);
    expect(notices({ gateError: { code: "external-mcp-non-loopback" } })).toEqual([
      "gateNonLoopback",
    ]);
    expect(notices({ gateError: { message: "Owner only." } })).toEqual([]);
  });

  it("flags an expired integration for the saved workspace only", () => {
    expect(notices({ integration })).toEqual([]);
    expect(
      notices({ integration: { ...integration, expiresAt: "2026-12-01T00:00:00.000Z" } }),
    ).toEqual(["integrationExpired"]);
    const expired = {
      status: "expired" as const,
      origin: ORIGIN,
      endpoint: null,
      integrationId: null,
      expiresAt: "2026-12-01T00:00:00.000Z",
    };
    expect(notices({ integration: expired })).toEqual(["integrationExpired"]);
    expect(notices({ integration: { ...expired, origin: "https://other.example" } })).toEqual([]);
  });
});
