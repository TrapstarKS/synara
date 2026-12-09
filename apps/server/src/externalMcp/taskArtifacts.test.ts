import { describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import { ThreadId, type OrchestrationThread } from "@synara/contracts";

import { ExternalMcpError, type ExternalMcpVerifiedClient } from "./Services/ExternalMcpService";
import { makeTaskArtifactsTool } from "./taskArtifacts";

const image = (id: string) => ({
  type: "image" as const,
  id,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 10,
  sourcePath: `/Users/owner/private/${id}.png`,
});
const thread = {
  id: ThreadId.makeUnsafe("owned"),
  messages: [
    {
      id: "m1",
      role: "user",
      createdAt: "2026-12-08T00:00:01.000Z",
      attachments: [
        image("shot-1"),
        { type: "assistant-selection", id: "sel", assistantMessageId: "m0", text: "quote" },
      ],
    },
    { id: "m2", role: "assistant", createdAt: "2026-12-08T00:00:02.000Z", attachments: [] },
    {
      id: "m3",
      role: "assistant",
      createdAt: "2026-12-08T00:00:03.000Z",
      attachments: [image("shot-2"), image("shot-3")],
    },
  ],
} as unknown as OrchestrationThread;

const client = {} as ExternalMcpVerifiedClient;
const tool = makeTaskArtifactsTool({
  externalMcp: {
    assertTaskRead: (_client, threadId) =>
      threadId === "owned"
        ? Effect.void
        : Effect.fail(
            new ExternalMcpError({ code: "task_denied", message: "Not your task.", status: 403 }),
          ),
  },
  snapshot: { getThreadDetailById: () => Effect.succeed(Option.some(thread)) },
});
const call = async (args: Record<string, unknown>) => {
  const result = await Effect.runPromise(tool.handler(args, { client }));
  const content = result.content[0];
  return {
    isError: result.isError === true,
    text: content?.type === "text" ? content.text : "",
  };
};

describe("synara_list_task_artifacts", () => {
  it("lists every image newest first without disk paths", async () => {
    const result = await call({ threadId: "owned" });
    expect(result.isError).toBe(false);
    const payload = JSON.parse(result.text);
    expect(payload).toMatchObject({ untrusted: true, threadId: "owned", truncated: false });
    expect(payload.artifacts.map((a: { id: string }) => a.id)).toEqual([
      "shot-2",
      "shot-3",
      "shot-1",
    ]);
    expect(payload.artifacts[2]).toEqual({
      id: "shot-1",
      kind: "image",
      name: "shot-1.png",
      mimeType: "image/png",
      sizeBytes: 10,
      messageId: "m1",
      role: "user",
      createdAt: "2026-12-08T00:00:01.000Z",
    });
    expect(result.text).not.toContain("/Users/");
  });

  it("filters by message and caps by limit", async () => {
    const one = JSON.parse((await call({ threadId: "owned", messageId: "m1" })).text);
    expect(one.artifacts.map((a: { id: string }) => a.id)).toEqual(["shot-1"]);
    const capped = JSON.parse((await call({ threadId: "owned", limit: 2 })).text);
    expect(capped.artifacts).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it("refuses a thread outside the caller's scope and out-of-range limits", async () => {
    const denied = await call({ threadId: "foreign" });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(denied.text).error.code).toBe("task_denied");
    expect((await call({ threadId: "owned", limit: 101 })).isError).toBe(true);
    expect((await call({ threadId: "owned", path: "/etc" })).isError).toBe(true);
  });
});
