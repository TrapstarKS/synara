// FILE: hostedWorkspaceBots.ts
// Purpose: The agentes.chat workspace's bots, the computer each one works on, and moving a
//          bot's work to another computer (`PUT …/computer/target` with `workOnly`), for the
//          Devices page. Requests use the hosted workspace partition's session; only validated
//          display fields cross IPC, never cookies, tokens or connector URLs.
// Layer: Desktop main process
// Exports: HostedWorkspaceBots, registerHostedWorkspaceBotsIpc

import type {
  DesktopHostedWorkspaceBot,
  DesktopHostedWorkspaceBotMoveResult,
  DesktopHostedWorkspaceBotsState,
  DesktopHostedWorkspaceMachine,
  DesktopHostedWorkspaceSynaraConnector,
} from "@synara/contracts";
import { Option, Schema } from "effect";
import type { IpcMain, IpcMainInvokeEvent } from "electron";
import { HostedWorkspaceHttpError, requestHostedWorkspaceJson } from "./hostedWorkspaceRequest";
import { DESKTOP_IPC_CHANNELS } from "./ipcChannels";

const ID_PATTERN = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const Id = Schema.String.check(Schema.isPattern(ID_PATTERN));
const Text = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max));
const MAX_AGENTS = 500;
const MAX_MACHINES = 200;
/** Per-agent computer lookups when the workspace has no machines listing. */
const MAX_TARGET_LOOKUPS = 50;
const SYNARA_CONNECTOR_PREFIX = "Synara · ";

const AgentEntry = Schema.Struct({
  id: Id,
  name: Text(200),
  handle: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(200)))),
  machineId: Schema.optional(Schema.NullOr(Id)),
  workMachineId: Schema.optional(Schema.NullOr(Id)),
  archivedAt: Schema.optional(Schema.NullOr(Schema.String)),
});
const MachineEntry = Schema.Struct({
  id: Id,
  name: Text(200),
  online: Schema.optional(Schema.NullOr(Schema.Boolean)),
  hostname: Schema.optional(Schema.NullOr(Schema.String.check(Schema.isMaxLength(255)))),
});
const ConnectorEntry = Schema.Struct({
  label: Text(200),
  status: Text(64),
});
const ComputerTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("none") }),
  Schema.Struct({
    kind: Schema.Literal("machine"),
    machineId: Id,
    name: Text(200),
    online: Schema.optional(Schema.NullOr(Schema.Boolean)),
  }),
]);
const AgentComputer = Schema.Struct({ target: ComputerTarget });
const Organizations = Schema.Struct({
  organizations: Schema.Array(Schema.Struct({ id: Schema.String })),
});
const MoveInput = Schema.Struct({ agentId: Id, machineId: Id });

const decodeAgent = Schema.decodeUnknownOption(AgentEntry);
const decodeMachine = Schema.decodeUnknownOption(MachineEntry);
const decodeConnector = Schema.decodeUnknownOption(ConnectorEntry);
const decodeTarget = Schema.decodeUnknownSync(ComputerTarget);
const decodeAgentComputer = Schema.decodeUnknownSync(AgentComputer);
const decodeOrganizations = Schema.decodeUnknownSync(Organizations);
const decodeMoveInput = Schema.decodeUnknownSync(MoveInput);

/** `{ [key]: [...] }` or a bare array; anything else is not a listing. */
function listing(value: unknown, key: string): unknown[] {
  if (Array.isArray(value)) return value;
  const entries =
    value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  if (Array.isArray(entries)) return entries;
  throw new Error("Invalid workspace listing.");
}

/** Keeps the well-formed entries; one odd row must not hide the rest. */
function entriesOf<T>(
  values: unknown[],
  decode: (value: unknown) => Option.Option<T>,
  limit: number,
): T[] {
  const out: T[] = [];
  for (const value of values) {
    if (out.length >= limit) break;
    const decoded = decode(value);
    if (Option.isSome(decoded)) out.push(decoded.value);
  }
  return out;
}

type Unavailable = Extract<DesktopHostedWorkspaceBotsState, { status: "unavailable" }>;

function unavailableFor(error: unknown): Unavailable {
  if (error instanceof HostedWorkspaceHttpError) {
    if (error.status === 401) return { status: "unavailable", reason: "signed-out" };
    if (error.status === 403) return { status: "unavailable", reason: "forbidden" };
  }
  return { status: "unavailable", reason: "failed" };
}

export interface HostedWorkspaceBotsOptions {
  /** The saved HTTPS workspace origin, or null. */
  configuredOrigin: () => Promise<string | null>;
  /** The org open in Synara's workspace view (or the saved connection's), or null. */
  workspaceOrg: (origin: string) => Promise<string | null>;
  hostedFetch: typeof fetch;
}

export class HostedWorkspaceBots {
  constructor(private readonly options: HostedWorkspaceBotsOptions) {}

  private request(origin: string, path: string, method?: string, body?: unknown) {
    return requestHostedWorkspaceJson(this.options.hostedFetch, origin, path, method, body);
  }

  private async target(): Promise<{ origin: string; orgId: string } | Unavailable> {
    const origin = await this.options.configuredOrigin().catch(() => null);
    if (!origin) return { status: "unavailable", reason: "no-workspace" };
    const known = await this.options.workspaceOrg(origin).catch(() => null);
    if (known && ID_PATTERN.test(known)) return { origin, orgId: known };
    const { organizations } = decodeOrganizations(await this.request(origin, "/api/app/me"));
    const only = organizations.length === 1 ? organizations[0]!.id : null;
    return only && ID_PATTERN.test(only)
      ? { origin, orgId: only }
      : { status: "unavailable", reason: "no-organization" };
  }

  async list(): Promise<DesktopHostedWorkspaceBotsState> {
    try {
      const target = await this.target();
      if ("status" in target) return target;
      const base = `/api/app/organizations/${target.orgId}`;
      const agents: DesktopHostedWorkspaceBot[] = entriesOf(
        listing(await this.request(target.origin, `${base}/agents`), "agents"),
        decodeAgent,
        MAX_AGENTS,
      )
        .filter((agent) => !agent.archivedAt)
        .map((agent) => ({
          id: agent.id,
          name: agent.name,
          handle: agent.handle || null,
          machineId: agent.machineId ?? null,
          workMachineId: agent.workMachineId ?? null,
        }));
      const [machines, synaraConnectors] = await Promise.all([
        this.machines(target.origin, base, agents),
        this.synaraConnectors(target.origin, base),
      ]);
      return { status: "ready", agents, machines, synaraConnectors };
    } catch (error) {
      return unavailableFor(error);
    }
  }

  private async machines(
    origin: string,
    base: string,
    agents: readonly DesktopHostedWorkspaceBot[],
  ): Promise<DesktopHostedWorkspaceMachine[]> {
    try {
      return entriesOf(
        listing(await this.request(origin, `${base}/machines`), "machines"),
        decodeMachine,
        MAX_MACHINES,
      ).map((machine) => ({
        id: machine.id,
        name: machine.name,
        online: machine.online ?? null,
        hostname: machine.hostname || null,
      }));
    } catch (error) {
      if (error instanceof HostedWorkspaceHttpError && error.status === 401) throw error;
    }
    // Without a listing, the computers the bots work on still have names: ask each bot's target.
    const found = new Map<string, DesktopHostedWorkspaceMachine>();
    await Promise.all(
      agents.slice(0, MAX_TARGET_LOOKUPS).map(async (agent) => {
        try {
          const { target } = decodeAgentComputer(
            await this.request(origin, `${base}/agents/${agent.id}/computer`),
          );
          if (target.kind === "machine")
            found.set(target.machineId, {
              id: target.machineId,
              name: target.name,
              online: target.online ?? null,
              hostname: null,
            });
        } catch {
          // One bot's computer is optional; its row falls back to the id.
        }
      }),
    );
    return [...found.values()];
  }

  /** Label and status of the `Synara · <hostname>` connectors; their URLs and keys stay out. */
  private async synaraConnectors(
    origin: string,
    base: string,
  ): Promise<DesktopHostedWorkspaceSynaraConnector[]> {
    try {
      return entriesOf(
        listing(await this.request(origin, `${base}/connectors/custom`), "servers"),
        decodeConnector,
        MAX_MACHINES,
      )
        .filter((server) => server.label.startsWith(SYNARA_CONNECTOR_PREFIX))
        .map((server) => ({ label: server.label, status: server.status }));
    } catch {
      // Marks only; reading connectors may need more rights than reading bots.
      return [];
    }
  }

  async move(input: unknown): Promise<DesktopHostedWorkspaceBotMoveResult> {
    let agentId: string;
    let machineId: string;
    try {
      ({ agentId, machineId } = decodeMoveInput(input));
    } catch {
      throw new Error("Invalid bot move.");
    }
    try {
      const target = await this.target();
      if ("status" in target)
        return { status: target.reason === "signed-out" ? "signed-out" : "failed" };
      decodeTarget(
        await this.request(
          target.origin,
          `/api/app/organizations/${target.orgId}/agents/${agentId}/computer/target`,
          "PUT",
          { machineId, workOnly: true },
        ),
      );
      return { status: "moved" };
    } catch (error) {
      const unavailable = unavailableFor(error);
      return {
        status:
          unavailable.reason === "signed-out" || unavailable.reason === "forbidden"
            ? unavailable.reason
            : "failed",
      };
    }
  }
}

/** The renderer's main frame only, like the other hosted workspace handlers. */
export function registerHostedWorkspaceBotsIpc(
  ipcMain: Pick<IpcMain, "handle" | "removeHandler">,
  options: {
    isTrustedSender: (event: IpcMainInvokeEvent) => boolean;
    bots: () => HostedWorkspaceBots;
  },
): void {
  const channels = DESKTOP_IPC_CHANNELS.hostedWorkspace.bots;
  ipcMain.removeHandler(channels.list);
  ipcMain.handle(channels.list, (event) => {
    if (!options.isTrustedSender(event)) throw new Error("Invalid workspace bots request.");
    return options.bots().list();
  });
  ipcMain.removeHandler(channels.move);
  ipcMain.handle(channels.move, (event, input: unknown) => {
    if (!options.isTrustedSender(event)) throw new Error("Invalid workspace bots request.");
    return options.bots().move(input);
  });
}
