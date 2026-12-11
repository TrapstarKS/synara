import { EnvironmentId, ORCHESTRATION_WS_METHODS, ThreadId } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.fn((_method: string, _params: unknown) => Promise.resolve());

vi.mock("./environmentApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./environmentApi")>()),
  getSharedPeerEnvironmentApi: () => ({ request }),
}));

import { useStore } from "../../store";
import { markPeerThreadSeen } from "./peerThreadActions";

const target = {
  environmentId: EnvironmentId.makeUnsafe("env-peer-a"),
  threadId: ThreadId.makeUnsafe("thread-1"),
};

describe("markPeerThreadSeen", () => {
  beforeEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    request.mockReset();
    request.mockImplementation(() => Promise.resolve());
  });

  afterEach(() => {
    useStore.setState(useStore.getInitialState(), true);
    vi.restoreAllMocks();
  });

  it("sends the cleared notification to the computer that owns the thread", () => {
    markPeerThreadSeen(target, "2026-12-11T10:00:00.000Z", {
      dismissedStatusKey: "Error:turn-1:boom",
    });
    expect(request).toHaveBeenCalledWith(ORCHESTRATION_WS_METHODS.markThreadSeen, {
      threadId: target.threadId,
      seenAt: "2026-12-11T10:00:00.000Z",
      dismissedStatusKey: "Error:turn-1:boom",
    });
  });

  it("sends a plain read without a cleared notification", () => {
    markPeerThreadSeen(target, "2026-12-11T10:00:00.000Z");
    expect(request).toHaveBeenCalledWith(ORCHESTRATION_WS_METHODS.markThreadSeen, {
      threadId: target.threadId,
      seenAt: "2026-12-11T10:00:00.000Z",
    });
  });
});
