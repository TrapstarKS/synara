import { randomBytes, randomUUID } from "node:crypto";
import * as FS from "node:fs/promises";
import * as Path from "node:path";
import * as OS from "node:os";
import { ExternalMcpCapability, type DesktopHostedSynaraConnectionState } from "@synara/contracts";
import {
  allowedExternalMcpTools,
  EXTERNAL_MCP_TOOL_POLICY_VERSION,
  externalMcpToolAccess,
} from "@synara/shared/externalMcpToolAccess";
import { normalizeHostedWorkspaceOrigin } from "@synara/shared/hostedWorkspace";

// D1: least privilege, reads only. No tasks:write, automations:*, runtime:*, computer:control,
// memory:write (D6) or events:ack.
// BOT-115 widens it only with the bindings' union, and only while caller identity is required.
const CAPABILITIES = [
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
] as const satisfies readonly ExternalMcpCapability[];
const ID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const KNOWN_CAPABILITIES = new Set<string>(ExternalMcpCapability.literals);
type SavedConnection = {
  origin: string;
  endpoint: string;
  integrationId: string;
  connectorId: string;
  orgId: string;
  expiresAt: string;
  /** EXTERNAL_MCP_TOOL_POLICY_VERSION applied at connect; files written before it count as 0. */
  policyVersion: number;
  /** Capabilities granted at connect; files written before BOT-115 count as D1. */
  capabilities: ExternalMcpCapability[];
};
type ProjectGrant = { projectId: string; title: string };
const emptyState = (): DesktopHostedSynaraConnectionState => ({
  status: "disconnected",
  origin: null,
  endpoint: null,
  integrationId: null,
  expiresAt: null,
  policyVersion: null,
  capabilities: [],
  projects: [],
});
/** Keeps only well-formed grants from the local listing; titles are display data, never secrets. */
const projectGrants = (value: unknown): ProjectGrant[] =>
  Array.isArray(value)
    ? value
        .filter(
          (entry): entry is ProjectGrant =>
            typeof entry?.projectId === "string" && typeof entry?.title === "string",
        )
        .slice(0, 100)
        .map(({ projectId, title }) => ({ projectId, title }))
    : [];

/** The hosted app receives one scoped credential, never the desktop's owner token. */
export class HostedSynaraConnection {
  private operation: Promise<unknown> = Promise.resolve();
  private workspaceUrl: string | null = null;
  constructor(
    private readonly options: {
      file: string;
      configuredOrigin: () => Promise<string | null>;
      localRequest: (path: string, body?: unknown) => Promise<unknown>;
      endpoint: () => Promise<string>;
      hostedFetch: typeof fetch;
    },
  ) {}

  observeWorkspace(url: string): void {
    const parsed = URL.parse(url);
    const orgId = parsed && /^\/org\/([^/]+)(?:\/|$)/.exec(parsed.pathname)?.[1];
    if (parsed && orgId && ID.test(orgId)) this.workspaceUrl = url;
  }

  private serialize<T>(work: () => Promise<T>): Promise<T> {
    const next = this.operation.catch(() => undefined).then(work);
    this.operation = next;
    return next;
  }

  private async saved(): Promise<SavedConnection | null> {
    try {
      const stat = await FS.lstat(this.options.file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 8192) return null;
      const value = JSON.parse(await FS.readFile(this.options.file, "utf8"));
      if (
        normalizeHostedWorkspaceOrigin(value.origin ?? "") !== value.origin ||
        !ID.test(value.connectorId ?? "") ||
        !ID.test(value.orgId ?? "") ||
        !/^mcp_int_[\w-]+$/.test(value.integrationId ?? "") ||
        !Number.isFinite(Date.parse(value.expiresAt)) ||
        !this.validEndpoint(value.endpoint)
      )
        return null;
      return {
        ...value,
        policyVersion: Number.isInteger(value.policyVersion) ? value.policyVersion : 0,
        capabilities: Array.isArray(value.capabilities)
          ? value.capabilities.filter((entry: unknown) => KNOWN_CAPABILITIES.has(String(entry)))
          : [...CAPABILITIES],
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw new Error("Could not read the Synara workspace connection.", { cause: error });
    }
  }

  private validEndpoint(value: unknown): value is string {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return Boolean(
      url &&
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      /^\/mcp\/hosts\/[\w-]{1,64}$/.test(url.pathname),
    );
  }

  private async store(saved: SavedConnection | null): Promise<void> {
    if (!saved) {
      await FS.rm(this.options.file, { force: true });
      return;
    }
    const directory = Path.dirname(this.options.file);
    await FS.mkdir(directory, { recursive: true, mode: 0o700 });
    const stat = await FS.lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error("Unsafe connection directory.");
    const temporary = `${this.options.file}.${randomUUID()}.tmp`;
    try {
      await FS.writeFile(temporary, JSON.stringify(saved), { flag: "wx", mode: 0o600 });
      await FS.rename(temporary, this.options.file);
    } finally {
      await FS.rm(temporary, { force: true });
    }
  }

  private async hosted(origin: string, path: string, method = "GET", body?: unknown): Promise<any> {
    const response = await this.options.hostedFetch(new URL(path, origin), {
      method,
      credentials: "include",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        Origin: origin,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      if (response.status === 401) throw new Error("Sign in to agentes.chat inside Synara first.");
      if (response.status === 403)
        throw new Error("Your workspace account cannot manage connections.");
      throw new Error(`The workspace connection failed (${response.status}).`);
    }
    if (response.status === 204) return null;
    let text = "";
    const decoder = new TextDecoder();
    for await (const chunk of response.body ?? []) {
      text += decoder.decode(chunk, { stream: true });
      if (text.length > 2 * 1024 * 1024) throw new Error("Workspace response exceeds the limit.");
    }
    text += decoder.decode();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("Invalid workspace response.");
    }
  }

  private currentOrg(origin: string): string | null {
    const current = this.workspaceUrl ? URL.parse(this.workspaceUrl) : null;
    return current?.origin === origin
      ? (/^\/org\/([^/]+)(?:\/|$)/.exec(current.pathname)?.[1] ?? null)
      : null;
  }

  /** The live local integration behind `saved`, or null when it or its remote connector is gone. */
  private async activeIntegration(
    saved: SavedConnection,
  ): Promise<{ capabilities?: unknown; allowedProjects?: unknown } | null> {
    const integrations = await this.options.localRequest("/api/mcp/external/integrations");
    const integration = Array.isArray(integrations)
      ? integrations.find(
          (entry) =>
            entry.integrationId === saved.integrationId &&
            entry.pairedAt &&
            !entry.revokedAt &&
            Date.parse(entry.expiresAt) > Date.now(),
        )
      : undefined;
    if (!integration) return null;
    const listing = await this.hosted(
      saved.origin,
      `/api/app/organizations/${saved.orgId}/connectors/custom`,
    );
    return Array.isArray(listing.servers) &&
      listing.servers.some(
        (server: any) =>
          server.id === saved.connectorId &&
          server.serverUrl === saved.endpoint &&
          server.status === "active",
      )
      ? integration
      : null;
  }

  /**
   * D1 ∪ (callerRequired ? the bindings' union : ∅). Bindings belong to the saved
   * integration, so a first connection, or one the server cannot describe, gets D1 only.
   */
  private async capabilities(saved: SavedConnection | null): Promise<ExternalMcpCapability[]> {
    const granted = new Set<ExternalMcpCapability>(CAPABILITIES);
    if (!saved) return [...granted];
    try {
      const value = (await this.options.localRequest(
        `/api/mcp/external/integrations/bot-capabilities?integrationId=${encodeURIComponent(saved.integrationId)}`,
      )) as { callerRequired?: unknown; unionCapabilities?: unknown } | null;
      if (value?.callerRequired === true && Array.isArray(value.unionCapabilities)) {
        for (const capability of value.unionCapabilities) {
          if (KNOWN_CAPABILITIES.has(String(capability)))
            granted.add(capability as ExternalMcpCapability);
        }
      }
    } catch {
      // Fail closed to D1.
    }
    return [...granted];
  }

  private connectedState(
    saved: Pick<
      SavedConnection,
      "origin" | "endpoint" | "integrationId" | "expiresAt" | "policyVersion"
    >,
    grant: { capabilities: readonly ExternalMcpCapability[]; projects: ProjectGrant[] },
  ): DesktopHostedSynaraConnectionState {
    return {
      status: "connected",
      origin: saved.origin,
      endpoint: saved.endpoint,
      integrationId: saved.integrationId,
      expiresAt: saved.expiresAt,
      policyVersion: saved.policyVersion,
      capabilities: [...grant.capabilities],
      projects: grant.projects,
    };
  }

  private grantOf(integration: { capabilities?: unknown; allowedProjects?: unknown }) {
    const known = new Set<string>(CAPABILITIES);
    return {
      capabilities: Array.isArray(integration.capabilities)
        ? integration.capabilities.filter(
            (capability): capability is ExternalMcpCapability =>
              typeof capability === "string" && known.has(capability),
          )
        : [],
      projects: projectGrants(integration.allowedProjects),
    };
  }

  async getState(): Promise<DesktopHostedSynaraConnectionState> {
    const saved = await this.saved();
    if (!saved || saved.origin !== (await this.options.configuredOrigin())) return emptyState();
    // D3: a lapsed 30-day integration is reported so the Bots screen can ask to reconnect;
    // the date stays so the Permissions panel can say "expired".
    if (Date.parse(saved.expiresAt) <= Date.now())
      return {
        ...emptyState(),
        status: "expired",
        origin: saved.origin,
        expiresAt: saved.expiresAt,
      };
    const orgId = this.currentOrg(saved.origin);
    if (orgId && orgId !== saved.orgId) return emptyState();
    try {
      if (saved.endpoint !== (await this.options.endpoint())) return emptyState();
      const integration = await this.activeIntegration(saved);
      return integration ? this.connectedState(saved, this.grantOf(integration)) : emptyState();
    } catch {
      return emptyState();
    }
  }

  connect(input: { url: string }): Promise<DesktopHostedSynaraConnectionState> {
    return this.serialize(async () => {
      const origin = normalizeHostedWorkspaceOrigin(input?.url ?? "");
      if (!origin || origin !== (await this.options.configuredOrigin()))
        throw new Error("Save this HTTPS workspace address in Synara before connecting.");
      const existing = await this.saved();
      const endpoint = await this.options.endpoint();
      if (!this.validEndpoint(endpoint))
        throw new Error("No valid Synara remote endpoint is available.");
      const currentOrg = this.currentOrg(origin);
      const me = await this.hosted(origin, "/api/app/me");
      const organizations = Array.isArray(me.organizations) ? me.organizations : [];
      const organization = currentOrg
        ? organizations.find((entry: { id: string }) => entry.id === currentOrg)
        : organizations.length === 1
          ? organizations[0]
          : null;
      if (!organization || !ID.test(organization.id))
        throw new Error("Open the intended workspace inside Synara before connecting.");
      const orgId = organization.id;
      const capabilities = await this.capabilities(existing);
      if (
        existing &&
        existing.origin === origin &&
        existing.orgId === orgId &&
        existing.endpoint === endpoint &&
        existing.policyVersion === EXTERNAL_MCP_TOOL_POLICY_VERSION &&
        sameCapabilities(existing.capabilities, capabilities) &&
        Date.parse(existing.expiresAt) > Date.now()
      ) {
        const integration = await this.activeIntegration(existing);
        if (integration) return this.connectedState(existing, this.grantOf(integration));
      }
      return this.recreate(origin, orgId, endpoint, existing, capabilities);
    });
  }

  /**
   * Owner-requested "Reapply policy": recreates the saved connection with the current
   * tool table and grants, then revokes the previous integration and connector. With a
   * current policy a failure keeps the previous connection; an outdated one fails closed.
   */
  reapply(): Promise<DesktopHostedSynaraConnectionState> {
    return this.serialize(async () => {
      const existing = await this.saved();
      if (!existing) throw new Error("Connect Synara before reapplying its policy.");
      return this.reapplySaved(
        existing,
        existing.policyVersion !== EXTERNAL_MCP_TOOL_POLICY_VERSION,
      );
    });
  }

  /**
   * Boot-time reclassification: a connection saved under an older tool policy is
   * recreated with the current one. If that fails, the connection is removed
   * (fail closed) instead of keeping the old grants.
   */
  reconcilePolicy(): Promise<DesktopHostedSynaraConnectionState | null> {
    return this.serialize(async () => {
      const existing = await this.saved();
      if (!existing || existing.policyVersion === EXTERNAL_MCP_TOOL_POLICY_VERSION) return null;
      return this.reapplySaved(existing, true);
    });
  }

  private async reapplySaved(
    existing: SavedConnection,
    failClosed: boolean,
  ): Promise<DesktopHostedSynaraConnectionState> {
    try {
      const endpoint = await this.options.endpoint();
      if (
        existing.origin !== (await this.options.configuredOrigin()) ||
        !this.validEndpoint(endpoint)
      )
        throw new Error("The saved workspace connection no longer matches this Synara.");
      return await this.recreate(
        existing.origin,
        existing.orgId,
        endpoint,
        existing,
        await this.capabilities(existing),
      );
    } catch (error) {
      if (!failClosed) throw error;
      await this.options
        .localRequest("/api/mcp/external/integrations/revoke", {
          integrationId: existing.integrationId,
        })
        .catch(() => undefined);
      await this.store(null);
      await this.hosted(
        existing.origin,
        `/api/app/organizations/${existing.orgId}/connectors/custom/${existing.connectorId}`,
        "DELETE",
      ).catch(() => undefined);
      return emptyState();
    }
  }

  private async recreate(
    origin: string,
    orgId: string,
    endpoint: string,
    existing: SavedConnection | null,
    capabilities: ExternalMcpCapability[],
  ): Promise<DesktopHostedSynaraConnectionState> {
    // D2/D3: explicit current projects (never "all", which also grants future
    // ones) and a 30-day grant. The server accepts at most 100 project ids.
    const projects = await this.options.localRequest("/api/mcp/external/projects");
    const granted = projectGrants(
      Array.isArray(projects)
        ? projects
            .filter(
              (project: { id?: unknown }) =>
                typeof project?.id === "string" && project.id.length > 0,
            )
            .map((project: { id: string; title?: unknown }) => ({
              projectId: project.id,
              title: typeof project.title === "string" ? project.title : project.id,
            }))
        : [],
    );
    const projectIds = granted.map((project) => project.projectId);
    if (projectIds.length === 0)
      throw new Error("Add a project in Synara before connecting the workspace.");
    const label = `Synara · ${OS.hostname()}`.slice(0, 80);
    const created = (await this.options.localRequest("/api/mcp/external/integrations", {
      name: label,
      projectScope: "selected",
      projectIds,
      capabilities,
      expiresInDays: 30,
      clientKind: "other",
    })) as { integration: { integrationId: string; expiresAt: string }; pairingCode: string };
    if (!created.integration?.integrationId || !created.pairingCode)
      throw new Error("Synara could not create the workspace connection.");
    const integrationId = created.integration.integrationId;
    let connectorId: string | null = null;
    try {
      const credential = `syn_mcp_v1_${randomBytes(32).toString("base64url")}`;
      await this.options.localRequest("/api/mcp/external/pair", {
        pairingCode: created.pairingCode,
        credential,
      });
      const base = `/api/app/organizations/${orgId}/connectors/custom`;
      const connected = await this.hosted(origin, base, "POST", {
        serverUrl: endpoint,
        apiKey: credential,
        label,
      });
      if (connected.status !== "connected" || !ID.test(connected.server?.id ?? ""))
        throw new Error("The workspace could not save the Synara connection.");
      connectorId = connected.server.id;
      const server = await this.hosted(origin, `${base}/${connectorId}/refresh`, "POST", {});
      if (
        !Array.isArray(server.tools) ||
        !server.tools.some((tool: any) => tool.name === "synara_overview")
      )
        throw new Error(
          "The workspace cannot reach Synara yet. Update both computers and try again.",
        );
      // Access comes from the shared table, never from the server's self-reported hints.
      const allowedTools = new Set<string>(allowedExternalMcpTools(capabilities));
      const tools = server.tools.filter(
        (tool: any) => allowedTools.has(tool.name) && externalMcpToolAccess(tool.name) !== "off",
      );
      await this.hosted(origin, `${base}/${connectorId}/tools`, "PUT", {
        label,
        tools: tools.map((tool: any) => ({
          name: tool.name,
          label: tool.label || tool.name,
          access: externalMcpToolAccess(tool.name),
          confirmed: true,
        })),
      });
      await this.store({
        origin,
        endpoint,
        integrationId,
        connectorId: connected.server.id,
        orgId,
        expiresAt: created.integration.expiresAt,
        policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
        capabilities,
      });
    } catch (error) {
      await this.options
        .localRequest("/api/mcp/external/integrations/revoke", { integrationId })
        .catch(() => undefined);
      if (connectorId)
        await this.hosted(
          origin,
          `/api/app/organizations/${orgId}/connectors/custom/${connectorId}`,
          "DELETE",
        ).catch(() => undefined);
      throw error;
    }
    if (existing) {
      // The server moves bindings, caller identity and its secret to the new integration
      // before revoking the old one. If that fails, revoke anyway: never keep the old grant.
      const revoke = (body: object) =>
        this.options.localRequest("/api/mcp/external/integrations/revoke", {
          integrationId: existing.integrationId,
          ...body,
        });
      await revoke({ replacedByIntegrationId: integrationId })
        .catch(() => revoke({}))
        .catch(() => undefined);
      await this.hosted(
        existing.origin,
        `/api/app/organizations/${existing.orgId}/connectors/custom/${existing.connectorId}`,
        "DELETE",
      ).catch(() => undefined);
    }
    return this.connectedState(
      {
        origin,
        endpoint,
        integrationId,
        expiresAt: created.integration.expiresAt,
        policyVersion: EXTERNAL_MCP_TOOL_POLICY_VERSION,
      },
      { capabilities: CAPABILITIES, projects: granted },
    );
  }

  disconnect(): Promise<DesktopHostedSynaraConnectionState> {
    return this.serialize(async () => {
      const saved = await this.saved();
      if (!saved) return emptyState();
      await this.options.localRequest("/api/mcp/external/integrations/revoke", {
        integrationId: saved.integrationId,
      });
      await this.store(null);
      await this.hosted(
        saved.origin,
        `/api/app/organizations/${saved.orgId}/connectors/custom/${saved.connectorId}`,
        "DELETE",
      ).catch(() => undefined);
      return emptyState();
    });
  }
}

function sameCapabilities(
  left: readonly ExternalMcpCapability[],
  right: readonly ExternalMcpCapability[],
): boolean {
  const set = new Set(left);
  return set.size === new Set(right).size && right.every((entry) => set.has(entry));
}
