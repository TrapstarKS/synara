import * as FS from "node:fs/promises";
import * as Path from "node:path";
import * as OS from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXTERNAL_MCP_TOOL_POLICY_VERSION } from "@synara/shared/externalMcpToolAccess";
import { HostedSynaraConnection } from "./hostedSynaraConnection";

// D1 (BOT-02, BOT-20): reads only; no tasks:write, automations:*, runtime:*, memory:write.
const D1 = [
  "projects:read",
  "tasks:create",
  "tasks:read",
  "tasks:read-project",
  "tasks:wait",
  "activity:read",
  "changes:read",
  "memory:read",
  "library:read",
  "instructions:read",
];
const origin = "https://workspace.example";
const orgId = "11111111-2222-4333-8444-555555555555";
const connectorId = "22222222-2222-4333-8444-555555555555";
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => FS.rm(root, { recursive: true, force: true })));
});

async function harness(
  options: {
    unavailable?: boolean;
    savedOrigin?: string;
    ambiguous?: boolean;
    tools?: unknown[];
    projects?: Array<{ id: string; title: string }>;
    botCapabilities?: { callerRequired: boolean; unionCapabilities: string[] };
  } = {},
) {
  const root = await FS.mkdtemp(Path.join(OS.tmpdir(), "synara-hosted-link-"));
  roots.push(root);
  const expiresAt = "2099-01-01T00:00:00.000Z";
  const integrations: any[] = [];
  const servers: any[] = [];
  let createdServers = 0;
  const local = vi.fn(async (path: string, input?: any) => {
    if (path.endsWith("/integrations/revoke")) {
      const integration = integrations.find((entry) => entry.integrationId === input.integrationId);
      if (integration) integration.revokedAt = expiresAt;
      return { revoked: true };
    }
    if (path.endsWith("/pair")) return { integrationId: "mcp_int_test", expiresAt };
    if (path.includes("/integrations/bot-capabilities?"))
      return options.botCapabilities ?? { callerRequired: false, unionCapabilities: [] };
    if (path.endsWith("/projects")) return options.projects ?? [{ id: "project-a", title: "A" }];
    if (input) {
      const integrationId = integrations.length
        ? `mcp_int_test_${integrations.length}`
        : "mcp_int_test";
      integrations.push({
        integrationId,
        pairedAt: expiresAt,
        expiresAt,
        revokedAt: null,
        capabilities: input.capabilities,
        allowedProjects: input.projectIds.map((projectId: string) => ({
          projectId,
          title: `Title ${projectId}`,
        })),
      });
      return {
        integration: { integrationId, expiresAt },
        pairingCode: "syn_pair_v1_test",
      };
    }
    return integrations;
  });
  const hosted = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === "/api/app/me")
      return Response.json({
        organizations: options.ambiguous ? [{ id: orgId }, { id: connectorId }] : [{ id: orgId }],
      });
    if (path.endsWith("/refresh"))
      return Response.json({
        tools: options.unavailable
          ? []
          : (options.tools ?? [
              { name: "synara_overview", readOnlyHint: true, label: "Overview" },
              { name: "synara_create_task", readOnlyHint: false, sensitive: true, label: "Create" },
              { name: "synara_send_message", readOnlyHint: false, sensitive: true, label: "Send" },
              { name: "untrusted_other_tool", readOnlyHint: true, label: "Other" },
            ]),
      });
    if (init?.method === "DELETE") {
      const index = servers.findIndex((server) => path.endsWith(`/${server.id}`));
      if (index >= 0) servers.splice(index, 1);
      return new Response(null, { status: 204 });
    }
    if (path.endsWith("/tools")) return Response.json({ id: connectorId });
    if (init?.method === "POST") {
      const id = createdServers++ ? "33333333-2222-4333-8444-555555555555" : connectorId;
      const server = {
        id,
        serverUrl: JSON.parse(String(init.body)).serverUrl,
        status: "active",
        orgId: path.split("/")[4],
      };
      servers.push(server);
      return Response.json({ status: "connected", server });
    }
    return Response.json({
      servers: servers.filter((server) => server.orgId === path.split("/")[4]),
    });
  });
  const endpoint = vi.fn(async () => "https://hub.example/mcp/hosts/this-computer");
  const file = Path.join(root, "connection.json");
  const connection = new HostedSynaraConnection({
    file,
    configuredOrigin: async () => options.savedOrigin ?? origin,
    localRequest: local,
    endpoint,
    hostedFetch: hosted as typeof fetch,
  });
  return { connection, local, hosted, endpoint, file, servers, integrations };
}

/** Rewrites the saved file as one written before policy versions existed. */
async function makeLegacy(file: string) {
  const { policyVersion, ...legacy } = JSON.parse(await FS.readFile(file, "utf8"));
  expect(policyVersion).toBe(EXTERNAL_MCP_TOOL_POLICY_VERSION);
  await FS.writeFile(file, JSON.stringify(legacy));
}

describe("HostedSynaraConnection", () => {
  it("registers one scoped credential without storing or returning it and keeps sensitive tools gated", async () => {
    const h = await harness();
    const state = await h.connection.connect({ url: origin });
    expect(state.status).toBe("connected");
    const integration = h.local.mock.calls.find(([path]) => path.endsWith("/integrations"))![1];
    expect(integration.capabilities).toEqual(D1);
    const paired = h.local.mock.calls.find(([path]) => path.endsWith("/pair"))![1];
    expect(paired.credential).toMatch(/^syn_mcp_v1_[\w-]{43}$/);
    const registration = h.hosted.mock.calls.find(
      ([url, init]) => String(url).endsWith("/custom") && init?.method === "POST",
    )!;
    expect(JSON.parse(String(registration[1]!.body)).apiKey).toBe(paired.credential);
    const classification = h.hosted.mock.calls.find(([url]) => String(url).endsWith("/tools"))!;
    expect(JSON.parse(String(classification[1]!.body)).tools).toEqual([
      { name: "synara_overview", label: "Overview", access: "read", confirmed: true },
      { name: "synara_create_task", label: "Create", access: "approval", confirmed: true },
    ]);
    expect(JSON.stringify(state)).not.toContain(paired.credential);
    expect(await FS.readFile(h.file, "utf8")).not.toContain(paired.credential);
    const createdBefore = h.local.mock.calls.length;
    await h.connection.connect({ url: origin });
    expect(h.local.mock.calls.slice(createdBefore).every(([, input]) => input === undefined)).toBe(
      true,
    );
    expect(await h.connection.disconnect()).toMatchObject({ status: "disconnected" });
    await expect(FS.stat(h.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports a lapsed integration as expired without its endpoint or id", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    const saved = JSON.parse(await FS.readFile(h.file, "utf8"));
    const lapsed = "2020-01-01T00:00:00.000Z";
    await FS.writeFile(h.file, JSON.stringify({ ...saved, expiresAt: lapsed }));
    expect(await h.connection.getState()).toEqual({
      status: "expired",
      origin,
      endpoint: null,
      integrationId: null,
      expiresAt: lapsed,
      policyVersion: null,
      capabilities: [],
      projects: [],
    });
  });

  it("maps tool access from the shared table", async () => {
    // Server hints contradict the table on purpose: the table must win.
    const h = await harness({
      tools: [
        { name: "synara_overview", label: "Overview" },
        { name: "synara_read_task", readOnlyHint: false, label: "Read" },
        { name: "synara_create_task", readOnlyHint: true, label: "Create" },
      ],
    });
    await h.connection.connect({ url: origin });
    const classification = h.hosted.mock.calls.find(([url]) => String(url).endsWith("/tools"))!;
    expect(JSON.parse(String(classification[1]!.body)).tools).toEqual([
      { name: "synara_overview", label: "Overview", access: "read", confirmed: true },
      { name: "synara_read_task", label: "Read", access: "read", confirmed: true },
      { name: "synara_create_task", label: "Create", access: "approval", confirmed: true },
    ]);
  });

  it("omits unknown tools from the PUT", async () => {
    const h = await harness({
      tools: [
        { name: "synara_overview", readOnlyHint: true, label: "Overview" },
        { name: "synara_computer_control", readOnlyHint: true, label: "Computer" },
        { name: "untrusted_other_tool", readOnlyHint: true, label: "Other" },
      ],
    });
    await h.connection.connect({ url: origin });
    const classification = h.hosted.mock.calls.find(([url]) => String(url).endsWith("/tools"))!;
    expect(JSON.parse(String(classification[1]!.body)).tools.map((tool: any) => tool.name)).toEqual(
      ["synara_overview"],
    );
  });

  it("never requests all projects and grants the current ids for 30 days", async () => {
    const projects = Array.from({ length: 120 }, (_, index) => ({
      id: `project-${index}`,
      title: `P${index}`,
    }));
    const h = await harness({ projects });
    await h.connection.connect({ url: origin });
    const integration = h.local.mock.calls.find(([path]) => path.endsWith("/integrations"))![1];
    expect(integration).toMatchObject({ projectScope: "selected", expiresInDays: 30 });
    expect(integration.projectIds).toEqual(projects.slice(0, 100).map((project) => project.id));
  });

  it("fails without projects before creating the integration", async () => {
    const h = await harness({ projects: [] });
    await expect(h.connection.connect({ url: origin })).rejects.toThrow("Add a project");
    expect(h.local.mock.calls.some(([path, body]) => path.endsWith("/integrations") && body)).toBe(
      false,
    );
    expect(h.hosted.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
  });

  it("refuses an unconfigured origin before sending any request", async () => {
    const h = await harness();
    await expect(h.connection.connect({ url: "https://other.example" })).rejects.toThrow(
      "Save this HTTPS",
    );
    expect(h.hosted).not.toHaveBeenCalled();
    expect(h.local).not.toHaveBeenCalled();
  });

  it("requires an unambiguous signed-in organization before granting access", async () => {
    const h = await harness({ ambiguous: true });
    await expect(h.connection.connect({ url: origin })).rejects.toThrow(
      "Open the intended workspace",
    );
    expect(h.local).not.toHaveBeenCalled();
    h.connection.observeWorkspace(`${origin}/org/${orgId}/home`);
    expect(await h.connection.connect({ url: origin })).toMatchObject({ status: "connected" });
  });

  it("revokes the credential and removes the remote connector when discovery fails", async () => {
    const h = await harness({ unavailable: true });
    await expect(h.connection.connect({ url: origin })).rejects.toThrow("cannot reach Synara");
    expect(h.local).toHaveBeenCalledWith("/api/mcp/external/integrations/revoke", {
      integrationId: "mcp_int_test",
    });
    expect(h.hosted.mock.calls.some(([, init]) => init?.method === "DELETE")).toBe(true);
    expect(await h.connection.getState()).toMatchObject({ status: "disconnected" });
  });

  it("recreates a connector removed in the workspace without reusing its old grant", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    h.servers.splice(0);
    expect(await h.connection.getState()).toMatchObject({ status: "disconnected" });
    expect(await h.connection.connect({ url: origin })).toMatchObject({
      status: "connected",
      integrationId: "mcp_int_test_1",
    });
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.servers).toHaveLength(1);
  });

  it("reconnects when this computer's hub endpoint changes", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    const endpoint = "https://hub.example/mcp/hosts/new-computer";
    h.endpoint.mockResolvedValue(endpoint);
    expect(await h.connection.getState()).toMatchObject({ status: "disconnected" });
    expect(await h.connection.connect({ url: origin })).toMatchObject({
      status: "connected",
      endpoint,
    });
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.servers.at(-1).serverUrl).toBe(endpoint);
    expect(h.servers).toHaveLength(1);
  });

  it("uses the currently open organization before considering a saved connection", async () => {
    const h = await harness({ ambiguous: true });
    h.connection.observeWorkspace(`${origin}/org/${orgId}/home`);
    await h.connection.connect({ url: origin });
    h.connection.observeWorkspace(`${origin}/org/${connectorId}/home`);
    expect(await h.connection.getState()).toMatchObject({ status: "disconnected" });
    expect(await h.connection.connect({ url: origin })).toMatchObject({ status: "connected" });
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.servers.at(-1).orgId).toBe(connectorId);
    expect(h.servers).toHaveLength(1);
  });

  it("reapplies policy for an old saved connection", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    await makeLegacy(h.file);
    expect(await h.connection.reconcilePolicy()).toMatchObject({
      status: "connected",
      integrationId: "mcp_int_test_1",
    });
    expect(JSON.parse(await FS.readFile(h.file, "utf8")).policyVersion).toBe(
      EXTERNAL_MCP_TOOL_POLICY_VERSION,
    );
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.servers).toHaveLength(1);
  });

  it("reapplies a connection saved under the previous policy version", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    const saved = JSON.parse(await FS.readFile(h.file, "utf8"));
    await FS.writeFile(
      h.file,
      JSON.stringify({ ...saved, policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION - 1 }),
    );
    expect(await h.connection.reconcilePolicy()).toMatchObject({
      status: "connected",
      integrationId: "mcp_int_test_1",
      policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
    });
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.integrations[1].revokedAt).toBeNull();
  });

  it("recreates an old saved connection on connect", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    await makeLegacy(h.file);
    expect(await h.connection.connect({ url: origin })).toMatchObject({
      integrationId: "mcp_int_test_1",
    });
    expect(h.integrations[0].revokedAt).toBeTruthy();
  });

  it("keeps a same-version connection", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    const callsBefore = h.local.mock.calls.length + h.hosted.mock.calls.length;
    expect(await h.connection.reconcilePolicy()).toBeNull();
    expect(h.local.mock.calls.length + h.hosted.mock.calls.length).toBe(callsBefore);
    expect(h.integrations).toHaveLength(1);
  });

  it("reports the grant behind a connected state", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    expect(await h.connection.getState()).toMatchObject({
      status: "connected",
      policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
      capabilities: D1,
      projects: [{ projectId: "project-a", title: "Title project-a" }],
    });
  });

  it("reports the expiry of an expired saved connection", async () => {
    const h = await harness();
    await h.connection.connect({ url: origin });
    const saved = JSON.parse(await FS.readFile(h.file, "utf8"));
    const expiresAt = "2000-01-01T00:00:00.000Z";
    await FS.writeFile(h.file, JSON.stringify({ ...saved, expiresAt }));
    expect(await h.connection.getState()).toMatchObject({ status: "expired", expiresAt });
  });

  it("reapply reaplica e revoga antiga", async () => {
    const h = await harness();
    const first = await h.connection.connect({ url: origin });
    const state = await h.connection.reapply();
    expect(state).toMatchObject({
      status: "connected",
      integrationId: "mcp_int_test_1",
      policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
      projects: [{ projectId: "project-a", title: "A" }],
    });
    expect(state.integrationId).not.toBe(first.integrationId);
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.integrations[1].revokedAt).toBeNull();
    expect(h.servers).toHaveLength(1);
    expect(h.servers[0].id).not.toBe(connectorId);
  });

  it("keeps the current connection when a same-version reapply fails", async () => {
    const options: { projects?: Array<{ id: string; title: string }> } = {};
    const h = await harness(options);
    await h.connection.connect({ url: origin });
    options.projects = [];
    await expect(h.connection.reapply()).rejects.toThrow("Add a project");
    expect(h.integrations[0].revokedAt).toBeNull();
    expect(await h.connection.getState()).toMatchObject({ status: "connected" });
  });

  it("refuses to reapply without a saved connection", async () => {
    const h = await harness();
    await expect(h.connection.reapply()).rejects.toThrow("Connect Synara");
    expect(h.local).not.toHaveBeenCalled();
  });

  it("revokes the previous integration when the policy cannot be reapplied", async () => {
    const options: { projects?: Array<{ id: string; title: string }> } = {};
    const h = await harness(options);
    await h.connection.connect({ url: origin });
    await makeLegacy(h.file);
    options.projects = [];
    expect(await h.connection.reconcilePolicy()).toMatchObject({ status: "disconnected" });
    expect(h.integrations).toHaveLength(1);
    expect(h.integrations[0].revokedAt).toBeTruthy();
    expect(h.servers).toHaveLength(0);
    await expect(FS.stat(h.file)).rejects.toMatchObject({ code: "ENOENT" });
  });

  describe("capabilities conditioned on required caller identity (BOT-115)", () => {
    const bcb = { callerRequired: true, unionCapabilities: ["tasks:write", "runtime:local"] };
    const created = (h: Awaited<ReturnType<typeof harness>>) =>
      h.local.mock.calls
        .filter(([path, body]) => path === "/api/mcp/external/integrations" && body)
        .map(([, body]) => body.capabilities);

    it("asks only D1 while caller identity is not required, even with bindings", async () => {
      const options: Parameters<typeof harness>[0] = {};
      const h = await harness(options);
      await h.connection.connect({ url: origin });
      options.botCapabilities = { ...bcb, callerRequired: false };
      expect(await h.connection.connect({ url: origin })).toMatchObject({
        integrationId: "mcp_int_test",
      });
      expect(created(h)).toEqual([D1]);
      expect(h.local).toHaveBeenCalledWith(
        "/api/mcp/external/integrations/bot-capabilities?integrationId=mcp_int_test",
      );
    });

    it("recreates with the BCB union and hands the old state to the new integration", async () => {
      const options: Parameters<typeof harness>[0] = {
        tools: [
          { name: "synara_overview", label: "Overview" },
          { name: "synara_send_message", label: "Send" },
        ],
      };
      const h = await harness(options);
      await h.connection.connect({ url: origin });
      options.botCapabilities = bcb;
      expect(await h.connection.connect({ url: origin })).toMatchObject({
        status: "connected",
        integrationId: "mcp_int_test_1",
      });
      expect(created(h)).toEqual([D1, [...D1, "tasks:write", "runtime:local"]]);
      expect(h.local).toHaveBeenCalledWith("/api/mcp/external/integrations/revoke", {
        integrationId: "mcp_int_test",
        replacedByIntegrationId: "mcp_int_test_1",
      });
      const puts = h.hosted.mock.calls.filter(([url]) => String(url).endsWith("/tools"));
      expect(JSON.parse(String(puts.at(-1)![1]!.body)).tools.map((tool: any) => tool.name)).toEqual(
        ["synara_overview", "synara_send_message"],
      );
      expect(JSON.parse(await FS.readFile(h.file, "utf8")).capabilities).toEqual([
        ...D1,
        "tasks:write",
        "runtime:local",
      ]);
      // Same union: no further recreation.
      await h.connection.connect({ url: origin });
      expect(created(h)).toHaveLength(2);
    });

    it("keeps the union when a policy change recreates the connection", async () => {
      const options: Parameters<typeof harness>[0] = {};
      const h = await harness(options);
      await h.connection.connect({ url: origin });
      options.botCapabilities = bcb;
      await makeLegacy(h.file);
      expect(await h.connection.reconcilePolicy()).toMatchObject({
        integrationId: "mcp_int_test_1",
      });
      expect(created(h).at(-1)).toEqual([...D1, "tasks:write", "runtime:local"]);
      expect(h.local).toHaveBeenCalledWith("/api/mcp/external/integrations/revoke", {
        integrationId: "mcp_int_test",
        replacedByIntegrationId: "mcp_int_test_1",
      });
    });

    it("still revokes the old integration when the server cannot hand over its state", async () => {
      const options: Parameters<typeof harness>[0] = {};
      const h = await harness(options);
      await h.connection.connect({ url: origin });
      options.botCapabilities = bcb;
      const revoke = h.local.getMockImplementation()!;
      h.local.mockImplementation(async (path: string, input?: any) => {
        if (input?.replacedByIntegrationId) throw new Error("transfer failed");
        return revoke(path, input);
      });
      await h.connection.connect({ url: origin });
      expect(h.local).toHaveBeenCalledWith("/api/mcp/external/integrations/revoke", {
        integrationId: "mcp_int_test",
      });
      expect(h.integrations[0].revokedAt).toBeTruthy();
    });

    it("treats a connection saved before BOT-115 as D1 and ignores unknown capabilities", async () => {
      const options: Parameters<typeof harness>[0] = {};
      const h = await harness(options);
      await h.connection.connect({ url: origin });
      const { capabilities, ...legacy } = JSON.parse(await FS.readFile(h.file, "utf8"));
      expect(capabilities).toEqual(D1);
      await FS.writeFile(h.file, JSON.stringify(legacy));
      options.botCapabilities = { callerRequired: true, unionCapabilities: ["admin:everything"] };
      expect(await h.connection.connect({ url: origin })).toMatchObject({
        integrationId: "mcp_int_test",
      });
      expect(created(h)).toEqual([D1]);
    });
  });
});
