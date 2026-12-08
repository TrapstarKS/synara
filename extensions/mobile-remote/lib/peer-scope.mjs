// Mirror of the peer-scope constants in packages/contracts/src/ws.ts (the companion
// cannot import contracts). peer-scope.test.mjs fails when the two drift.
export const WS_SESSION_SCOPE_HEADER = "x-synara-session-scope";
export const WS_SESSION_SCOPE_PEER = "peer";
export const WS_PEER_ROUTE_HEADER = "x-synara-peer-route";
