import { EnvironmentId, ThreadId, WS_METHODS } from "@synara/contracts";
import { describe, expect, it, vi } from "vitest";

import type { EnvironmentApi } from "~/lib/peers/environmentApi";

import { readEnvironmentMateCardAction } from "./useCardAnswer";

const input = { threadId: ThreadId.makeUnsafe("thread-mac"), cardId: "card-1", optionId: "start" };

describe("readEnvironmentMateCardAction", () => {
  it("answers a remote thread's card on that computer, through the peer relay", async () => {
    const request = vi.fn(async () => undefined);
    const cardAction = readEnvironmentMateCardAction({
      kind: "peer",
      environmentId: EnvironmentId.makeUnsafe("env-mac"),
      readNativeApi: () => {
        throw new Error("a remote card must not reach this window's server");
      },
      request,
    } as unknown as EnvironmentApi);
    await cardAction?.(input);
    expect(request).toHaveBeenCalledExactlyOnceWith(WS_METHODS.matesCardAction, input);
  });

  it("answers a local thread's card on this window's server", async () => {
    const localCardAction = vi.fn(async () => undefined);
    const cardAction = readEnvironmentMateCardAction({
      kind: "local",
      environmentId: null,
      readNativeApi: () => ({ mates: { cardAction: localCardAction } }),
    } as unknown as EnvironmentApi);
    await cardAction?.(input);
    expect(localCardAction).toHaveBeenCalledExactlyOnceWith(input);
    expect(
      readEnvironmentMateCardAction({
        kind: "local",
        environmentId: null,
        readNativeApi: () => undefined,
      } as unknown as EnvironmentApi),
    ).toBeNull();
  });
});
