// Per-environment API handles. The local handle reuses the window's existing
// transport and NativeApi unchanged; a peer handle owns its own `WsTransport`
// against the local server's `/peers/<environmentId>/ws` relay. The renderer
// never sees peer credentials: the relay authenticates on the server side.
import {
  ORCHESTRATION_WS_METHODS,
  type ClientOrchestrationCommand,
  type EnvironmentId,
  type NativeApi,
  type OrchestrationSettleTurnDispatchResult,
  type ThreadId,
} from "@synara/contracts";
import type { ComposerTurnApi } from "../composerTurnSettlement";
import { readNativeApi } from "../../nativeApi";
import { WsTransport, rawSocketUrl, type WsThreadResumeCursors } from "../../wsTransport";
import { getConnectionClients } from "../hosts/connectionClients";

/** The transport surface an environment handle exposes. */
export type EnvironmentTransport = Pick<
  WsTransport,
  "request" | "subscribe" | "onStateChange" | "getState" | "dispose"
>;

export interface EnvironmentApi {
  readonly kind: "local" | "peer";
  /** Null for the local handle before the window knows its environment. */
  readonly environmentId: EnvironmentId | null;
  /** The window's NativeApi for local. Peers have none: use `request`/`subscribe`. */
  readNativeApi(): NativeApi | undefined;
  request: WsTransport["request"];
  subscribe: WsTransport["subscribe"];
  onStateChange: WsTransport["onStateChange"];
}

export interface PeerEnvironmentApi extends EnvironmentApi {
  readonly kind: "peer";
  readonly environmentId: EnvironmentId;
  /** Holds the transport open; the last release disposes it. */
  retain(): () => void;
}

export type CreatePeerTransport = (environmentId: EnvironmentId) => EnvironmentTransport;

/**
 * The relay URL on the window's own server, keeping its origin and query. The relay names a
 * computer by its environmentId, or by its companion id until the first contact records the
 * environmentId (`peerFirstContact.ts`).
 */
export function peerEnvironmentSocketUrl(
  address: string,
  baseUrl: string = rawSocketUrl(null),
): string {
  const url = new URL(baseUrl);
  url.pathname = `/peers/${encodeURIComponent(address)}/ws`;
  url.hash = "";
  return url.toString();
}

/**
 * What a peer transport asks the window about its peer's journal: the resume
 * cursors of that peer's threads (never the local ones) and a server instance
 * change, after which those cursors no longer apply.
 */
export interface PeerTransportHooks {
  buildThreadSubscribeInput: (
    environmentId: EnvironmentId,
    threadId: ThreadId,
  ) => ReturnType<WsThreadResumeCursors["build"]>;
  clearThreadCursor: (environmentId: EnvironmentId, threadId: ThreadId) => void;
  onGenerationChanged: (environmentId: EnvironmentId) => void;
}

let peerTransportHooks: PeerTransportHooks | null = null;

/** Installs the window's hooks; returns a cleanup that removes them if still current. */
export function setPeerTransportHooks(hooks: PeerTransportHooks): () => void {
  peerTransportHooks = hooks;
  return () => {
    if (peerTransportHooks === hooks) peerTransportHooks = null;
  };
}

/** Peer cursors for one environment. Without hooks a restart asks for a full snapshot. */
export function peerThreadResumeCursors(environmentId: EnvironmentId): WsThreadResumeCursors {
  return {
    build: (threadId) =>
      peerTransportHooks?.buildThreadSubscribeInput(environmentId, threadId) ?? { threadId },
    clear: (threadId) => peerTransportHooks?.clearThreadCursor(environmentId, threadId),
  };
}

export const createDefaultPeerTransport: CreatePeerTransport = (environmentId) =>
  new WsTransport(peerEnvironmentSocketUrl(environmentId), {
    threadResumeCursors: peerThreadResumeCursors(environmentId),
    onGenerationChanged: () => peerTransportHooks?.onGenerationChanged(environmentId),
  });

/** The current API, untouched. Its transport is resolved on each call, never eagerly. */
export const LOCAL_ENVIRONMENT_API: EnvironmentApi = Object.freeze({
  kind: "local",
  environmentId: null,
  readNativeApi,
  request: ((...args) =>
    getConnectionClients().execution.request(...args)) as WsTransport["request"],
  subscribe: ((...args) =>
    getConnectionClients().execution.subscribe(...args)) as WsTransport["subscribe"],
  onStateChange: ((...args) =>
    getConnectionClients().execution.onStateChange(...args)) as WsTransport["onStateChange"],
});

export type EnvironmentDispatchCommand = (
  command: ClientOrchestrationCommand,
) => Promise<{ sequence: number }>;

/**
 * Dispatches an orchestration command to the environment the API belongs to: the window's
 * NativeApi for local, the peer relay socket for a peer. Null while the local API is not ready.
 * Sends exactly once; a transport failure reaches the caller and is never re-sent here.
 */
export function readEnvironmentDispatchCommand(
  api: EnvironmentApi,
): EnvironmentDispatchCommand | null {
  if (api.kind === "local") {
    const nativeApi = api.readNativeApi();
    return nativeApi ? (command) => nativeApi.orchestration.dispatchCommand(command) : null;
  }
  return (command) =>
    api.request<{ sequence: number }>(ORCHESTRATION_WS_METHODS.dispatchCommand, { command });
}

/**
 * The composer-turn calls for the environment (DEV-51): the window's NativeApi for local, the
 * peer relay socket for a peer. A peer's transport settles a send whose acknowledgement was
 * lost when that computer offers settlement; `settleTurnDispatch` only resolves the original
 * command and never starts a turn. Null while the local API is not ready.
 */
export function readEnvironmentComposerTurnApi(api: EnvironmentApi): ComposerTurnApi | null {
  if (api.kind === "local") return api.readNativeApi() ?? null;
  return {
    orchestration: {
      dispatchCommand: (command) =>
        api.request<{ sequence: number }>(ORCHESTRATION_WS_METHODS.dispatchCommand, { command }),
      settleTurnDispatch: (input) =>
        api.request<OrchestrationSettleTurnDispatchResult>(
          ORCHESTRATION_WS_METHODS.settleTurnDispatch,
          input,
        ),
    },
  };
}

/**
 * A peer handle whose transport opens on first use, so building one has no side
 * effects (safe in render). Releasing the last lease disposes the transport; a
 * later call opens a fresh one, which a React StrictMode remount relies on.
 */
export function createPeerEnvironmentApi(
  environmentId: EnvironmentId,
  createTransport: CreatePeerTransport = createDefaultPeerTransport,
): PeerEnvironmentApi {
  let transport: EnvironmentTransport | null = null;
  let leases = 0;
  const open = (): EnvironmentTransport => {
    transport ??= createTransport(environmentId);
    return transport;
  };
  return Object.freeze({
    kind: "peer",
    environmentId,
    readNativeApi: () => undefined,
    request: ((...args) => open().request(...args)) as WsTransport["request"],
    subscribe: ((...args) => open().subscribe(...args)) as WsTransport["subscribe"],
    onStateChange: ((...args) => open().onStateChange(...args)) as WsTransport["onStateChange"],
    retain: () => {
      leases++;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        leases--;
        if (leases > 0 || !transport) return;
        const current = transport;
        transport = null;
        void current.dispose();
      };
    },
  });
}

// One handle per peer for the window, so the open thread's provider and the
// background subscriptions share a single relay socket. A handle without
// leases holds no transport, so keeping it cached costs nothing.
const sharedPeerEnvironmentApis = new Map<EnvironmentId, PeerEnvironmentApi>();

export function getSharedPeerEnvironmentApi(environmentId: EnvironmentId): PeerEnvironmentApi {
  let api = sharedPeerEnvironmentApis.get(environmentId);
  if (!api) {
    api = createPeerEnvironmentApi(environmentId);
    sharedPeerEnvironmentApis.set(environmentId, api);
  }
  return api;
}

/** Forgets cached handles. Live leases keep their transport until released. */
export function resetSharedPeerEnvironmentApis(): void {
  sharedPeerEnvironmentApis.clear();
}
