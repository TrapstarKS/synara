import { EnvironmentId, MessageId, ORCHESTRATION_WS_METHODS, ThreadId } from "@synara/contracts";
import { ASYNC_USER_INPUT_NOT_PENDING } from "@synara/shared/asyncUserInput";
import { afterEach, expect, it, vi } from "vitest";
import { renderHook } from "vitest-browser-react";

import type { EnvironmentApi } from "~/lib/peers/environmentApi";
import { useAsyncUserInputResponse } from "./useAsyncUserInputResponse";

const retryPeerThreadDetailSync = vi.hoisted(() => vi.fn());
vi.mock("~/lib/peers/PeerEnvironmentSubscriptions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/peers/PeerEnvironmentSubscriptions")>()),
  retryPeerThreadDetailSync,
}));

afterEach(() => {
  retryPeerThreadDetailSync.mockReset();
});

it("dismisses a batch on its owning peer and refreshes only when another client resolved it first", async () => {
  const threadId = ThreadId.makeUnsafe("peer-thread");
  const environmentId = EnvironmentId.makeUnsafe("env-peer");
  const messageIds = [MessageId.makeUnsafe("question"), MessageId.makeUnsafe("other")];
  const request = vi
    .fn()
    .mockResolvedValueOnce({ sequence: 1 })
    .mockRejectedValueOnce(new Error(ASYNC_USER_INPUT_NOT_PENDING))
    .mockRejectedValueOnce(new Error("Connection lost"));
  const peerApi: EnvironmentApi = {
    kind: "peer",
    environmentId,
    readNativeApi: vi.fn(),
    request,
    subscribe: vi.fn(),
    onStateChange: vi.fn(),
  };
  const { result } = await renderHook(() => useAsyncUserInputResponse(threadId, peerApi));
  await result.current.dismiss(messageIds);
  expect(request).toHaveBeenCalledExactlyOnceWith(ORCHESTRATION_WS_METHODS.dispatchCommand, {
    command: {
      type: "thread.async-user-input.dismiss",
      threadId,
      messageIds,
      commandId: expect.any(String),
      createdAt: expect.any(String),
    },
  });
  expect(retryPeerThreadDetailSync).not.toHaveBeenCalled();
  await result.current.dismiss(messageIds);
  expect(retryPeerThreadDetailSync).toHaveBeenCalledExactlyOnceWith(environmentId, threadId);
  await expect(result.current.dismiss(messageIds)).rejects.toThrow("Connection lost");
  expect(request).toHaveBeenCalledTimes(3);
  expect(retryPeerThreadDetailSync).toHaveBeenCalledTimes(1);
  expect(peerApi.readNativeApi).not.toHaveBeenCalled();
});
