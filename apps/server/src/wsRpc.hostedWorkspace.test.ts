import { DEFAULT_SERVER_SETTINGS, type McpConnector } from "@synara/contracts";
import { Effect } from "effect";
import { describe, expect, it, vi } from "vitest";
import { CurrentManagedAttachmentPrincipal } from "./managedAttachmentPrincipal";
import { CurrentWsSessionRole } from "./wsConnectionSessions";
import { McpConnectorError } from "./mcpConnectors/Services/McpConnectors";
import { readConfiguredHostedWorkspace, updateServerSettingsForSession } from "./wsRpc";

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
