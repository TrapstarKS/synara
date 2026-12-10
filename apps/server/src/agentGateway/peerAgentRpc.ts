// FILE: peerAgentRpc.ts
// Purpose: The unary RPC and typed refusals the peer agent tools share: one request on an open
//          bridge socket, and the stable error codes a `computerId`/`environmentId` call returns.
// Layer: agent gateway

import WebSocket from "ws";

import { remoteUnaryRpc } from "../hostConnections/unaryRpc";
import { errorText } from "./toolInput";
import { GatewayToolError } from "./toolRuntime";

/** Typed refusals of a peer call; each is a stable `error.code`. */
export const PEER_AGENT_ERROR_CODES = {
  /** The computer's "agents may work here" permission is off (DEV-75). */
  permissionDenied: "peer_permission_denied",
  /** The bridge, the companion or the paired computer cannot be reached now. */
  offline: "peer_offline",
  /** The computer is no longer paired (removed, re-paired, or its bridge closed with 1008). */
  revoked: "peer_revoked",
} as const;

export class PeerAgentBridgeError extends Error {
  constructor(
    readonly code: (typeof PEER_AGENT_ERROR_CODES)["offline" | "revoked"],
    message: string,
  ) {
    super(message);
  }
}

export const peerOffline = () =>
  new PeerAgentBridgeError(
    PEER_AGENT_ERROR_CODES.offline,
    "The paired computer is unreachable right now. Try again when it is online.",
  );
export const peerRevoked = () =>
  new PeerAgentBridgeError(
    PEER_AGENT_ERROR_CODES.revoked,
    "This computer is no longer paired. Pair it again in Synara Settings.",
  );

const nextRequestId = (() => {
  let counter = 0;
  return () => String(++counter);
})();

/** One unary RPC on the bridge; a 1008 close (peer removed) is a revocation. */
export async function peerCall(
  socket: WebSocket,
  tag: string,
  payload: unknown,
  signal: AbortSignal,
): Promise<unknown> {
  let closeCode: number | null = null;
  const onClose = (code: number) => {
    closeCode = code;
  };
  socket.once("close", onClose);
  try {
    return await remoteUnaryRpc(socket, tag, payload, signal, nextRequestId());
  } catch (error) {
    if (closeCode === 1008) throw peerRevoked();
    if (closeCode !== null || socket.readyState !== WebSocket.OPEN) throw peerOffline();
    // A remote refusal message is data: kept as a detail, never as the error itself.
    throw new GatewayToolError("peer_refused", "The paired computer refused the request.", {
      remoteMessage: errorText(error).slice(0, 500),
    });
  } finally {
    socket.off("close", onClose);
  }
}
