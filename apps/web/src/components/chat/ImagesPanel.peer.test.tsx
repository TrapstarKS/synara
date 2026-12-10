// FILE: ImagesPanel.peer.test.tsx
// Purpose: The image gallery of a thread on another paired computer reads that computer's store
//          partition, fetches attachments through this computer's peer attachment route, and
//          never resolves a file path of that computer against this one.
// Layer: Component test

import { EnvironmentId, MessageId, ThreadId } from "@synara/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { makeState, makeThread } from "../../storeTestFixtures";
import { useStore } from "../../store";
import type { AppState } from "../../storeState";
import type { ChatMessage } from "../../types";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const hoisted = vi.hoisted(() => ({
  api: { kind: "peer", environmentId: "env-peer" } as {
    kind: string;
    environmentId: string | null;
  },
}));

vi.mock("~/lib/peers/EnvironmentApiProvider", () => ({ useEnvironmentApi: () => hoisted.api }));
vi.mock("~/lib/peers/PeerEnvironmentSubscriptions", () => ({
  getPeerSubscriptionManager: () => ({ openThread: () => () => undefined }),
}));
vi.mock("../../store", async (original) => {
  const actual = await original<typeof import("../../store")>();
  return {
    ...actual,
    useStore: Object.assign(
      (selector: (state: AppState) => unknown) => selector(actual.useStore.getState()),
      actual.useStore,
    ),
  };
});

import { ThreadImagesPanel } from "./ImagesPanel";

const threadId = ThreadId.makeUnsafe("peer-images-thread");
const message: ChatMessage = {
  id: MessageId.makeUnsafe("message-1"),
  role: "user",
  text: "look ![local](/Users/mac/screenshot.png)",
  createdAt: "2026-10-10T10:00:00.000Z",
  streaming: false,
  attachments: [
    {
      type: "image",
      id: "att_v2_0123456789abcdef0123456789abcdef",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 10,
      previewUrl: "/attachments/att_v2_0123456789abcdef0123456789abcdef",
    },
  ],
};
const initialState = useStore.getState();

describe("ThreadImagesPanel for a peer chat", () => {
  beforeEach(() => {
    hoisted.api = { kind: "peer", environmentId: PEER };
  });
  afterEach(() => {
    useStore.setState(initialState, true);
  });

  it("lists attachments through the peer attachment route and skips the owner's file paths", () => {
    useStore.setState({
      ...initialState,
      peerStateByEnvironmentId: {
        [PEER]: makeState(makeThread({ id: threadId, messages: [message] })),
      },
    } as AppState);

    const html = renderToStaticMarkup(<ThreadImagesPanel threadId={threadId} cwd="/local/cwd" />);

    expect(html).toContain("/peers/env-peer/attachments/att_v2_0123456789abcdef0123456789abcdef");
    expect(html).toContain("photo.png");
    expect(html).not.toContain("screenshot.png");
    expect(html).not.toContain('src="/attachments/');
  });

  it("does not show this computer's thread of the same id", () => {
    useStore.setState({
      ...initialState,
      ...makeState(makeThread({ id: threadId, messages: [message] })),
    } as AppState);

    const html = renderToStaticMarkup(<ThreadImagesPanel threadId={threadId} cwd={null} />);

    expect(html).not.toContain("photo.png");
  });

  it("keeps a local chat's own attachment URLs and file paths", () => {
    hoisted.api = { kind: "local", environmentId: null };
    useStore.setState({
      ...initialState,
      ...makeState(makeThread({ id: threadId, messages: [message] })),
    } as AppState);

    const html = renderToStaticMarkup(<ThreadImagesPanel threadId={threadId} cwd={null} />);

    expect(html).toContain("photo.png");
    expect(html).toContain("screenshot.png");
    expect(html).not.toContain("/peers/");
  });
});
