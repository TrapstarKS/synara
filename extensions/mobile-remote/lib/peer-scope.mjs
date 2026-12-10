// Mirror of the peer-scope constants in packages/contracts/src/ws.ts (the companion
// cannot import contracts). peer-scope.test.mjs fails when the two drift.
export const WS_SESSION_SCOPE_HEADER = "x-synara-session-scope";
export const WS_SESSION_SCOPE_PEER = "peer";
export const WS_PEER_ROUTE_HEADER = "x-synara-peer-route";
export const WS_PEER_ACTOR_HEADER = "x-synara-peer-actor";
export const WS_PEER_ACTOR_HUMAN = "human";
export const WS_PEER_ACTOR_AGENT = "agent";

/**
 * The actor a bridge hop forwards (BOTN-D09): `human` only for that exact value,
 * anything else (absent, repeated, forged) is `agent`. Every hop rebuilds the
 * header from this, so no client value crosses unchecked.
 */
export function attestedPeerActor(value) {
  return value === WS_PEER_ACTOR_HUMAN ? WS_PEER_ACTOR_HUMAN : WS_PEER_ACTOR_AGENT;
}
