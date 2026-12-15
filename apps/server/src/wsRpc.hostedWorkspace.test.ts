import {
  DEFAULT_SERVER_SETTINGS,
  type HostedBotsReadInput,
  type HostedBotsReadResult,
  type McpConnector,
} from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { CurrentManagedAttachmentPrincipal } from "./managedAttachmentPrincipal";
import { CurrentWsSessionRole } from "./wsConnectionSessions";
import { McpConnectorError } from "./mcpConnectors/Services/McpConnectors";
import type { ExternalMcpError } from "./externalMcp/Services/ExternalMcpService";
import {
  readConfiguredHostedWorkspace,
  readHostedBotsForSession,
  updateServerSettingsForSession,
} from "./wsRpc";

const pairedDevice = <A, E>(effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.provideService(CurrentManagedAttachmentPrincipal, {
      ownerKind: "session" as const,
      ownerId: "remote-device:trusted-device",
    }),
  );

const workspaceConnector: McpConnector = {
  connectorId: "workspace",
  presetId: null,
  name: "Workspace",
  serverName: "workspace_connector",
  authKind: "oauth",
  status: "connected",
  createdAt: "2026-11-15T00:00:00.000Z",
  updatedAt: "2026-11-15T00:00:00.000Z",
  url: "https://workspace.example/mcp?token=private",
};

function harness(
  options: {
    enabled?: boolean;
    url?: string | undefined;
    connector?: McpConnector;
  } = {},
) {
  const overview = { agents: [], channels: [], tasks: [] };
  const connectors = {
    enabled: options.enabled ?? true,
    list: vi.fn(() => Effect.succeed([options.connector ?? workspaceConnector])),
    readHostedWorkspace: vi.fn(() => Effect.succeed(overview)),
  };
  const settings = {
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      ...(options.url !== undefined ? { hostedWorkspaceUrl: options.url } : {}),
    }),
  };
  return { connectors, settings, overview };
}

describe("paired hosted workspace reads", () => {
  it("allows only the configured workspace's existing MCP connector", async () => {
    const { connectors, settings, overview } = harness({ url: "https://workspace.example" });
    expect(
      await Effect.runPromise(
        pairedDevice(readConfiguredHostedWorkspace("workspace", settings, connectors)),
      ),
    ).toEqual(overview);
    expect(connectors.readHostedWorkspace).toHaveBeenCalledExactlyOnceWith("workspace");
  });

  it.each([
    undefined,
    "",
    "http://workspace.example",
    "https://another.example",
    "https://user:password@workspace.example",
  ])("refuses a workspace outside the shared configuration: %s", async (url) => {
    const { connectors, settings } = harness({ url });
    const error = await Effect.runPromise(
      pairedDevice(readConfiguredHostedWorkspace("workspace", settings, connectors)).pipe(
        Effect.flip,
      ),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });

  it.each([
    "https://another.example/mcp",
    "https://workspace.example/other",
    "https://user:password@workspace.example/mcp",
  ])("refuses an unrelated connector without exposing its URL: %s", async (url) => {
    const { connectors, settings } = harness({
      url: "https://workspace.example",
      connector: { ...workspaceConnector, url },
    });
    const error = await Effect.runPromise(
      pairedDevice(readConfiguredHostedWorkspace("workspace", settings, connectors)).pipe(
        Effect.flip,
      ),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });

  it("refuses unknown connector ids", async () => {
    const { connectors, settings } = harness({ url: "https://workspace.example" });
    await Effect.runPromise(
      pairedDevice(readConfiguredHostedWorkspace("missing", settings, connectors)).pipe(
        Effect.flip,
      ),
    );
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });

  it("does not call local process connectors", async () => {
    const { url: _url, ...fields } = workspaceConnector;
    const { connectors, settings } = harness({
      url: "https://workspace.example",
      connector: { ...fields, transport: "stdio", command: "node", args: [], envKeys: [] },
    });
    await Effect.runPromise(
      pairedDevice(readConfiguredHostedWorkspace("workspace", settings, connectors)).pipe(
        Effect.flip,
      ),
    );
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });

  it("does not expose connector failures to a paired client", async () => {
    const { connectors, settings } = harness({ url: "https://workspace.example" });
    const readHostedWorkspace = vi.fn(() =>
      Effect.fail(
        new McpConnectorError({ message: "https://workspace.example/mcp?token=private" }),
      ),
    );
    const error = await Effect.runPromise(
      pairedDevice(
        readConfiguredHostedWorkspace("workspace", settings, {
          ...connectors,
          readHostedWorkspace,
        }),
      ).pipe(Effect.flip),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
  });

  it("does not inspect or call disabled connectors", async () => {
    const { connectors, settings } = harness({
      enabled: false,
      url: "https://workspace.example",
    });
    await Effect.runPromise(
      pairedDevice(readConfiguredHostedWorkspace("workspace", settings, connectors)).pipe(
        Effect.flip,
      ),
    );
    expect(connectors.list).not.toHaveBeenCalled();
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });

  it("does not grant ordinary authenticated clients the paired-device exception", async () => {
    const { connectors, settings } = harness({ url: "https://workspace.example" });
    const error = await Effect.runPromise(
      readConfiguredHostedWorkspace("workspace", settings, connectors).pipe(
        Effect.provideService(CurrentManagedAttachmentPrincipal, {
          ownerKind: "session" as const,
          ownerId: "ordinary-session",
        }),
        Effect.flip,
      ),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(connectors.list).not.toHaveBeenCalled();
    expect(connectors.readHostedWorkspace).not.toHaveBeenCalled();
  });
});

function botsHarness(options: { url?: string; connector?: McpConnector } = {}) {
  const result: HostedBotsReadResult = {
    view: "overview",
    data: { untrusted: true, agents: [], channels: [], tasks: [] },
  };
  const connectors = {
    enabled: true,
    list: vi.fn(() => Effect.succeed([options.connector ?? workspaceConnector])),
    readHostedBots: vi.fn(
      (
        _input: HostedBotsReadInput,
        _principal: { ownerKind: string; ownerId: string },
      ): Effect.Effect<HostedBotsReadResult, McpConnectorError> => Effect.succeed(result),
    ),
  };
  const settings = {
    getSettings: Effect.succeed({
      ...DEFAULT_SERVER_SETTINGS,
      ...(options.url !== undefined ? { hostedWorkspaceUrl: options.url } : {}),
    }),
  };
  const synaraThreads = {
    threads: [
      {
        threadId: "thread-1",
        integrationId: "integration-1",
        integrationName: "Bots",
        origin: "created" as const,
        lastActivityAt: "2026-12-09T00:00:00.000Z",
      },
    ],
  };
  const externalMcp = {
    listIntegrationThreads: vi.fn(
      (_input: { limit: number }): Effect.Effect<typeof synaraThreads, ExternalMcpError> =>
        Effect.succeed(synaraThreads),
    ),
  };
  return { connectors, settings, result, externalMcp, synaraThreads };
}

const overviewInput: HostedBotsReadInput = { view: "overview", connectorId: "workspace" };

describe("server.readHostedBots guards", () => {
  it("lets a paired device read the configured workspace, keyed by its principal", async () => {
    const { connectors, settings, result, externalMcp } = botsHarness({
      url: "https://workspace.example",
    });
    const input: HostedBotsReadInput = {
      view: "conversation",
      connectorId: "workspace",
      conversationId: "general",
      before: "m-10",
    };
    expect(
      await Effect.runPromise(
        pairedDevice(readHostedBotsForSession(input, false, settings, connectors, externalMcp)),
      ),
    ).toEqual(result);
    expect(connectors.readHostedBots).toHaveBeenCalledExactlyOnceWith(input, {
      ownerKind: "session",
      ownerId: "remote-device:trusted-device",
    });
  });

  it.each([
    ["a divergent configured origin", "https://another.example", workspaceConnector.url],
    ["a connector on another origin", "https://workspace.example", "https://another.example/mcp"],
    ["a connector without /mcp", "https://workspace.example", "https://workspace.example/other"],
  ])("refuses a paired device for %s", async (_label, url, connectorUrl) => {
    const { connectors, settings, externalMcp } = botsHarness({
      url,
      connector: { ...workspaceConnector, url: connectorUrl },
    });
    const error = await Effect.runPromise(
      pairedDevice(
        readHostedBotsForSession(overviewInput, false, settings, connectors, externalMcp),
      ).pipe(Effect.flip),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(connectors.readHostedBots).not.toHaveBeenCalled();
  });

  it("refuses an ordinary non-owner session", async () => {
    const { connectors, settings, externalMcp } = botsHarness({ url: "https://workspace.example" });
    const error = await Effect.runPromise(
      readHostedBotsForSession(overviewInput, false, settings, connectors, externalMcp).pipe(
        Effect.provideService(CurrentManagedAttachmentPrincipal, {
          ownerKind: "session" as const,
          ownerId: "ordinary-session",
        }),
        Effect.flip,
      ),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(connectors.readHostedBots).not.toHaveBeenCalled();
  });

  it.each([false, true])("refuses an unknown or write view (owner: %s)", async (isOwner) => {
    const { connectors, settings, externalMcp } = botsHarness({ url: "https://workspace.example" });
    const input = {
      view: "sendToAgent",
      connectorId: "workspace",
    } as unknown as HostedBotsReadInput;
    await Effect.runPromise(
      pairedDevice(
        readHostedBotsForSession(input, isOwner, settings, connectors, externalMcp),
      ).pipe(Effect.flip),
    );
    expect(connectors.list).not.toHaveBeenCalled();
    expect(connectors.readHostedBots).not.toHaveBeenCalled();
  });

  it("lets the owner read any named connector without the shared configuration", async () => {
    const { connectors, settings, result, externalMcp } = botsHarness();
    const input: HostedBotsReadInput = { view: "wikiList", connectorId: "other-workspace" };
    expect(
      await Effect.runPromise(
        readHostedBotsForSession(input, true, settings, connectors, externalMcp),
      ),
    ).toEqual(result);
    expect(connectors.list).not.toHaveBeenCalled();
    expect(connectors.readHostedBots).toHaveBeenCalledExactlyOnceWith(input, {
      ownerKind: "local-loopback",
      ownerId: "local-loopback",
    });
  });

  it.each([false, true])(
    "never exposes the connector URL or token in errors (owner: %s)",
    async (isOwner) => {
      const { connectors, settings, externalMcp } = botsHarness({
        url: "https://workspace.example",
      });
      connectors.readHostedBots.mockImplementation(() =>
        Effect.fail(
          new McpConnectorError({ message: "https://workspace.example/mcp?token=private" }),
        ),
      );
      const error = await Effect.runPromise(
        pairedDevice(
          readHostedBotsForSession(overviewInput, isOwner, settings, connectors, externalMcp),
        ).pipe(Effect.flip),
      );
      expect(error.message).not.toContain("workspace.example");
      expect(error.message).not.toContain("private");
    },
  );

  const synaraThreadsInput: HostedBotsReadInput = {
    view: "synaraThreads",
    connectorId: "workspace",
  };

  it.each([false, true])(
    "serves integration threads from Synara, not the connector (owner: %s)",
    async (isOwner) => {
      const { connectors, settings, externalMcp, synaraThreads } = botsHarness({
        url: "https://workspace.example",
      });
      expect(
        await Effect.runPromise(
          pairedDevice(
            readHostedBotsForSession(
              synaraThreadsInput,
              isOwner,
              settings,
              connectors,
              externalMcp,
            ),
          ),
        ),
      ).toEqual({ view: "synaraThreads", data: synaraThreads });
      expect(externalMcp.listIntegrationThreads).toHaveBeenCalledExactlyOnceWith({ limit: 50 });
      expect(connectors.readHostedBots).not.toHaveBeenCalled();
    },
  );

  it("refuses integration threads to a paired device on a divergent origin", async () => {
    const { connectors, settings, externalMcp } = botsHarness({ url: "https://another.example" });
    const error = await Effect.runPromise(
      pairedDevice(
        readHostedBotsForSession(synaraThreadsInput, false, settings, connectors, externalMcp),
      ).pipe(Effect.flip),
    );
    expect(error.message).toBe("Workspace access is unavailable.");
    expect(externalMcp.listIntegrationThreads).not.toHaveBeenCalled();
  });

  it("refuses integration threads to an ordinary non-owner session", async () => {
    const { connectors, settings, externalMcp } = botsHarness({ url: "https://workspace.example" });
    await Effect.runPromise(
      readHostedBotsForSession(synaraThreadsInput, false, settings, connectors, externalMcp).pipe(
        Effect.provideService(CurrentManagedAttachmentPrincipal, {
          ownerKind: "session" as const,
          ownerId: "ordinary-session",
        }),
        Effect.flip,
      ),
    );
    expect(externalMcp.listIntegrationThreads).not.toHaveBeenCalled();
  });

  it("reports an owner read timeout as retryable", async () => {
    const { connectors, settings, externalMcp } = botsHarness();
    connectors.readHostedBots.mockImplementation(() =>
      Effect.fail(new McpConnectorError({ message: "slow", code: "hosted_read_timeout" })),
    );
    const error = await Effect.runPromise(
      readHostedBotsForSession(overviewInput, true, settings, connectors, externalMcp).pipe(
        Effect.flip,
      ),
    );
    expect(error).toMatchObject({ code: "hosted_read_timeout", retryable: true });
  });
});

describe("hosted workspace settings authority", () => {
  it("requires owner authority to change or clear the shared workspace URL", async () => {
    const updateSettingsView = vi.fn(() => Effect.succeed(DEFAULT_SERVER_SETTINGS));
    for (const hostedWorkspaceUrl of ["https://workspace.example", ""]) {
      const operation = updateServerSettingsForSession(
        { hostedWorkspaceUrl },
        { updateSettingsView },
      );
      await expect(
        Effect.runPromise(operation.pipe(Effect.provideService(CurrentWsSessionRole, "client"))),
      ).rejects.toThrow("Owner authorization");
      await Effect.runPromise(operation.pipe(Effect.provideService(CurrentWsSessionRole, "owner")));
    }
    expect(updateSettingsView).toHaveBeenCalledTimes(2);
  });

  it.each([{ autoUpdateProviderClis: true }, { enableProviderUpdateChecks: true }])(
    "requires owner authority for installation settings %j",
    async (input) => {
      const updateSettingsView = vi.fn(() => Effect.succeed(DEFAULT_SERVER_SETTINGS));
      const operation = updateServerSettingsForSession(input, { updateSettingsView });
      await expect(
        Effect.runPromise(operation.pipe(Effect.provideService(CurrentWsSessionRole, "client"))),
      ).rejects.toThrow("Owner authorization");
      expect(updateSettingsView).not.toHaveBeenCalled();
      await Effect.runPromise(operation.pipe(Effect.provideService(CurrentWsSessionRole, "owner")));
      expect(updateSettingsView).toHaveBeenCalledExactlyOnceWith(input);
    },
  );

  it("requires owner authority to import legacy provider settings", async () => {
    const updateSettingsView = vi.fn(() => Effect.succeed(DEFAULT_SERVER_SETTINGS));
    for (const input of [{ legacyProviders: {} }, { legacyProviderInstances: {} }]) {
      await expect(
        Effect.runPromise(
          updateServerSettingsForSession(input, { updateSettingsView }).pipe(
            Effect.provideService(CurrentWsSessionRole, "client"),
          ),
        ),
      ).rejects.toThrow("Owner authorization");
    }
    expect(updateSettingsView).not.toHaveBeenCalled();
  });

  it("preserves paired clients' existing access to other settings", async () => {
    const updateSettingsView = vi.fn(() => Effect.succeed(DEFAULT_SERVER_SETTINGS));
    await Effect.runPromise(
      updateServerSettingsForSession({ keepAwakeMode: "agent" }, { updateSettingsView }).pipe(
        Effect.provideService(CurrentWsSessionRole, "client"),
      ),
    );
    expect(updateSettingsView).toHaveBeenCalledExactlyOnceWith({ keepAwakeMode: "agent" });
  });
});
