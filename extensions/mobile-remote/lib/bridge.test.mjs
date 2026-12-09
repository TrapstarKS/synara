import assert from "node:assert/strict";
import test from "node:test";

import {
  bridgeLinkPath,
  bridgePeerId,
  forwardCompatibilityQuery,
  peerRouteTargetPath,
} from "./bridge.mjs";

test("bridge links reach only the feature or the bootstrap socket", () => {
  assert.equal(bridgeLinkPath("/mobile/bridge/peer-1/ws"), "/ws");
  assert.equal(bridgeLinkPath("/mobile/bridge/peer-1/ws/bootstrap?x=1"), "/ws/bootstrap");
  assert.equal(bridgeLinkPath("/mobile/bridge/peer-1/ws/other"), null);
  assert.equal(bridgeLinkPath("/mobile/bridge/peer-1/x/ws"), null);
  assert.equal(bridgeLinkPath("/ws"), null);
  assert.equal(bridgePeerId("/mobile/bridge/peer-1/ws/bootstrap"), "peer-1");
  assert.equal(bridgePeerId("/mobile/bridge/peer-1/ws/other"), null);
});

test("the remote peer route maps to Synara's feature or bootstrap socket only", () => {
  assert.equal(peerRouteTargetPath("/mobile/peer/ws?token=forged"), "/ws");
  assert.equal(peerRouteTargetPath("/mobile/peer/ws/bootstrap"), "/ws/bootstrap");
  assert.equal(peerRouteTargetPath("/mobile/peer/ws/negotiate"), null);
  assert.equal(peerRouteTargetPath("/mobile/peer"), null);
});

test("only the compatibility query is forwarded", () => {
  const target = forwardCompatibilityQuery(
    "/mobile/bridge/peer-1/ws?token=forged&x-synara-client-build=1.0.0&x-synara-protocol-epoch=1" +
      "&x-synara-protocol-revision=3&x-synara-server-instance=instance&scope=owner",
    new URL("ws://peer.invalid/mobile/peer/ws"),
  );
  assert.deepEqual(Object.fromEntries(target.searchParams), {
    "x-synara-client-build": "1.0.0",
    "x-synara-protocol-epoch": "1",
    "x-synara-protocol-revision": "3",
    "x-synara-server-instance": "instance",
  });
});
