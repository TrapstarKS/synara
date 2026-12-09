// The peer policy lives in @synara/shared so the web client hides the controls it denies (DEV-53).
export {
  isPeerMethodAllowed,
  PEER_ORCHESTRATION_METHOD_ACCESS,
  PEER_WS_METHOD_ACCESS,
  type PeerMethodAccess,
} from "@synara/shared/peerSessionPolicy";
