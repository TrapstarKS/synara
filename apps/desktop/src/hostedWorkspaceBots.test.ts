import type { IpcMainInvokeEvent } from "electron";
import { describe, expect, it, vi } from "vitest";
import { HostedWorkspaceBots, registerHostedWorkspaceBotsIpc } from "./hostedWorkspaceBots";
import { DESKTOP_IPC_CHANNELS } from "./ipcChannels";

const origin = "https://workspace.example";
const orgId = "11111111-2222-4333-8444-555555555555";
const ada = "aaaaaaaa-2222-4333-8444-555555555555";
const bob = "bbbbbbbb-2222-4333-8444-555555555555";
const mac = "cccccccc-2222-4333-8444-555555555555";
const pc = "dddddddd-2222-4333-8444-555555555555";
const base = `/api/app/organizations/${orgId}`;

type Route = (init?: RequestInit) => Response | Promise<Response>;

function harness(
  routes: Record<string, Route>,
  options: { org?: string | null; origin?: string | null } = {},
) {
  const hostedFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const route = routes[new URL(String(url)).pathname];
    return route ? route(init) : new Response("missing", { status: 404 });
  });
  const bots = new HostedWorkspaceBots({
    configuredOrigin: async () => (options.origin === undefined ? origin : options.origin),
    workspaceOrg: async () => (options.org === undefined ? orgId : options.org),
    hostedFetch: hostedFetch as unknown as typeof fetch,
  });
  return { bots, hostedFetch };
}

const agentsRoute: Route = () =>
  Response.json({
    agents: [
      { id: ada, name: "Ada", handle: "ada", machineId: mac, workMachineId: pc, extra: "kept out" },
      { id: bob, name: "Bob", handle: "bob", machineId: mac },
      { id: "not-a-uuid", name: "Broken" },
      { id: "eeeeeeee-2222-4333-8444-555555555555", name: "Gone", archivedAt: "2026-01-01" },
    ],
  });

describe("hosted workspace bots", () => {
  it("lists validated bots, computers and Synara connectors without secrets", async () => {
    const { bots, hostedFetch } = harness({
      [`${base}/agents`]: agentsRoute,
      [`${base}/machines`]: () =>
        Response.json({
          machines: [
            { id: mac, name: "MacBook", online: true, hostname: "macbook.local", token: "x" },
            { id: pc, name: "Office PC", online: false },
            { id: mac, name: "" },
          ],
        }),
      [`${base}/connectors/custom`]: () =>
        Response.json({
          servers: [
            {
              id: "1",
              label: "Synara · macbook.local",
              status: "active",
              serverUrl: "https://remote.example/mcp/hosts/x",
              apiKey: "secret",
            },
            { id: "2", label: "Linear", status: "active" },
          ],
        }),
    });
    const state = await bots.list();
    expect(state).toEqual({
      status: "ready",
      agents: [
        { id: ada, name: "Ada", handle: "ada", machineId: mac, workMachineId: pc },
        { id: bob, name: "Bob", handle: "bob", machineId: mac, workMachineId: null },
      ],
      machines: [
        { id: mac, name: "MacBook", online: true, hostname: "macbook.local" },
        { id: pc, name: "Office PC", online: false, hostname: null },
      ],
      synaraConnectors: [{ label: "Synara · macbook.local", status: "active" }],
    });
    expect(JSON.stringify(state)).not.toMatch(/secret|serverUrl|token/);
    const init = hostedFetch.mock.calls[0]![1]!;
    expect(init).toMatchObject({ credentials: "include", redirect: "error" });
    expect(init.headers).toEqual({ Origin: origin });
  });

  it("falls back to each bot's computer when the workspace has no machines listing", async () => {
    const { bots } = harness({
      [`${base}/agents`]: agentsRoute,
      [`${base}/agents/${ada}/computer`]: () =>
        Response.json({
          target: { kind: "machine", machineId: pc, name: "Office PC", online: true },
        }),
      [`${base}/agents/${bob}/computer`]: () => Response.json({ target: { kind: "none" } }),
    });
    const state = await bots.list();
    expect(state.status === "ready" && state.machines).toEqual([
      { id: pc, name: "Office PC", online: true, hostname: null },
    ]);
    expect(state.status === "ready" && state.synaraConnectors).toEqual([]);
  });

  it("reports signed-out, forbidden, malformed and missing-workspace states", async () => {
    await expect(
      harness({ [`${base}/agents`]: () => new Response("", { status: 401 }) }).bots.list(),
    ).resolves.toEqual({ status: "unavailable", reason: "signed-out" });
    await expect(
      harness({ [`${base}/agents`]: () => new Response("", { status: 403 }) }).bots.list(),
    ).resolves.toEqual({ status: "unavailable", reason: "forbidden" });
    await expect(
      harness({ [`${base}/agents`]: () => Response.json({ agents: "nope" }) }).bots.list(),
    ).resolves.toEqual({ status: "unavailable", reason: "failed" });
    await expect(harness({}, { origin: null }).bots.list()).resolves.toEqual({
      status: "unavailable",
      reason: "no-workspace",
    });
    await expect(
      harness(
        {
          "/api/app/me": () => Response.json({ organizations: [{ id: orgId }, { id: ada }] }),
        },
        { org: null },
      ).bots.list(),
    ).resolves.toEqual({ status: "unavailable", reason: "no-organization" });
  });

  it("uses the only workspace from /me when Synara has not opened one", async () => {
    const { bots } = harness(
      {
        "/api/app/me": () => Response.json({ organizations: [{ id: orgId }] }),
        [`${base}/agents`]: () => Response.json({ agents: [] }),
      },
      { org: null },
    );
    await expect(bots.list()).resolves.toMatchObject({ status: "ready", agents: [] });
  });

  it("moves only the bot's work computer and maps 401/403", async () => {
    const put = vi.fn((_init?: RequestInit) =>
      Response.json({ kind: "machine", machineId: pc, name: "Office PC", online: true }),
    );
    const { bots } = harness({ [`${base}/agents/${ada}/computer/target`]: put });
    await expect(bots.move({ agentId: ada, machineId: pc })).resolves.toEqual({ status: "moved" });
    expect(put.mock.calls[0]![0]).toMatchObject({ method: "PUT" });
    expect(JSON.parse(String(put.mock.calls[0]![0]!.body))).toEqual({
      machineId: pc,
      workOnly: true,
    });

    put.mockReturnValueOnce(new Response("", { status: 403 }));
    await expect(bots.move({ agentId: ada, machineId: pc })).resolves.toEqual({
      status: "forbidden",
    });
    put.mockReturnValueOnce(new Response("", { status: 401 }));
    await expect(bots.move({ agentId: ada, machineId: pc })).resolves.toEqual({
      status: "signed-out",
    });
    put.mockReturnValueOnce(Response.json({ kind: "elsewhere" }));
    await expect(bots.move({ agentId: ada, machineId: pc })).resolves.toEqual({ status: "failed" });
    await expect(bots.move({ agentId: "../me", machineId: pc })).rejects.toThrow(
      "Invalid bot move.",
    );
  });
});

describe("hosted workspace bots IPC", () => {
  function register(trusted: boolean) {
    type Handler = (event: IpcMainInvokeEvent, input?: unknown) => unknown;
    const handlers = new Map<string, Handler>();
    const bots = {
      list: vi.fn(async () => ({ status: "unavailable", reason: "signed-out" })),
      move: vi.fn(async () => ({ status: "moved" })),
    };
    registerHostedWorkspaceBotsIpc(
      {
        handle: (channel: string, handler: Handler) => void handlers.set(channel, handler),
        removeHandler: (channel: string) => void handlers.delete(channel),
      } as never,
      {
        isTrustedSender: () => trusted,
        bots: () => bots as unknown as HostedWorkspaceBots,
      },
    );
    const event = {} as IpcMainInvokeEvent;
    const channels = DESKTOP_IPC_CHANNELS.hostedWorkspace.bots;
    return { handlers, bots, event, channels };
  }

  it("serves the trusted main frame", async () => {
    const { handlers, bots, event, channels } = register(true);
    await expect(handlers.get(channels.list)!(event)).resolves.toEqual({
      status: "unavailable",
      reason: "signed-out",
    });
    const input = { agentId: ada, machineId: pc };
    await expect(handlers.get(channels.move)!(event, input)).resolves.toEqual({ status: "moved" });
    expect(bots.move).toHaveBeenCalledExactlyOnceWith(input);
  });

  it("refuses any other sender before touching the workspace", () => {
    const { handlers, bots, event, channels } = register(false);
    expect(() => handlers.get(channels.list)!(event)).toThrow("Invalid workspace bots request.");
    expect(() => handlers.get(channels.move)!(event, { agentId: ada, machineId: pc })).toThrow(
      "Invalid workspace bots request.",
    );
    expect(bots.list).not.toHaveBeenCalled();
    expect(bots.move).not.toHaveBeenCalled();
  });
});
