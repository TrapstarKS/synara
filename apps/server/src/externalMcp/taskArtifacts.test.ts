import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Effect, Option } from "effect";
import { ThreadId, type OrchestrationThread } from "@synara/contracts";

import type { ManagedAttachmentBlob } from "../persistence/Services/ManagedAttachments";
import { ExternalMcpError, type ExternalMcpVerifiedClient } from "./Services/ExternalMcpService";
import {
  makeReadTaskArtifactTool,
  makeTaskArtifactsTool,
  TASK_ARTIFACT_MAX_IMAGE_BYTES,
} from "./taskArtifacts";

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

describe("synara_read_task_artifact", () => {
  const PNG = Buffer.from("89504e470d0a1a0a", "hex");
  const ids = {
    small: "owned-00000000-0000-4000-8000-000000000001",
    large: "owned-00000000-0000-4000-8000-000000000002",
    text: "owned-00000000-0000-4000-8000-000000000003",
    zip: "owned-00000000-0000-4000-8000-000000000004",
    foreign: "foreign-00000000-0000-4000-8000-000000000005",
    managed: "att_v2_0123456789abcdef0123456789abcdef",
    managedForeign: "att_v2_fedcba9876543210fedcba9876543210",
  };
  let attachmentsDir = "";
  let readTool: ReturnType<typeof makeReadTaskArtifactTool>;

  beforeAll(() => {
    attachmentsDir = fs.mkdtempSync(path.join(os.tmpdir(), "task-artifacts-"));
    fs.writeFileSync(path.join(attachmentsDir, `${ids.small}.png`), PNG);
    fs.writeFileSync(
      path.join(attachmentsDir, `${ids.large}.png`),
      Buffer.alloc(TASK_ARTIFACT_MAX_IMAGE_BYTES + 1),
    );
    fs.writeFileSync(path.join(attachmentsDir, `${ids.text}.txt`), "hello notes");
    fs.writeFileSync(path.join(attachmentsDir, `${ids.zip}.zip`), "PK");
    fs.writeFileSync(path.join(attachmentsDir, `${ids.foreign}.png`), PNG);
    fs.mkdirSync(path.join(attachmentsDir, "managed"));
    fs.writeFileSync(path.join(attachmentsDir, "managed", "a.png"), PNG);
    fs.writeFileSync(path.join(attachmentsDir, "managed", "b.png"), PNG);

    const file = (id: string, name: string, mimeType: string) => ({
      type: "file" as const,
      id,
      name,
      mimeType,
      sizeBytes: 2,
    });
    const owned = {
      id: ThreadId.makeUnsafe("owned"),
      messages: [
        {
          id: "m1",
          role: "user",
          createdAt: "2026-12-08T00:00:01.000Z",
          attachments: [
            image(ids.small),
            image(ids.large),
            file(ids.text, "notes.txt", "text/plain"),
            file(ids.zip, "bundle.zip", "application/zip"),
            image(ids.foreign),
            image(ids.managed),
            image(ids.managedForeign),
          ],
        },
      ],
    } as unknown as OrchestrationThread;
    const blob = (attachmentId: string, relativePath: string, ownerThreadId: string) =>
      ({
        attachmentId,
        relativePath,
        ownerThreadId,
        state: "claimed",
        claimMessageId: "m1",
      }) as ManagedAttachmentBlob;
    const blobs = new Map([
      [ids.managed, blob(ids.managed, "managed/a.png", "owned")],
      [ids.managedForeign, blob(ids.managedForeign, "managed/b.png", "foreign")],
    ]);
    readTool = makeReadTaskArtifactTool({
      externalMcp: {
        assertTaskRead: (_client, threadId) =>
          threadId === "owned"
            ? Effect.void
            : Effect.fail(
                new ExternalMcpError({ code: "task_denied", message: "Not yours.", status: 403 }),
              ),
      },
      snapshot: { getThreadDetailById: () => Effect.succeed(Option.some(owned)) },
      attachmentsDir,
      attachments: {
        findClaimedById: ({ attachmentId }) =>
          Effect.succeed(Option.fromNullishOr(blobs.get(attachmentId))),
      },
    });
  });

  afterAll(() => fs.rmSync(attachmentsDir, { recursive: true, force: true }));

  const read = async (attachmentId: string, threadId = "owned") => {
    const result = await Effect.runPromise(
      readTool.handler({ threadId, attachmentId }, { client }),
    );
    const text = result.content[0]?.type === "text" ? result.content[0].text : "";
    return { result, isError: result.isError === true, json: JSON.parse(text) };
  };

  it("returns a small image as MCP image content without disk paths", async () => {
    for (const id of [ids.small, ids.managed]) {
      const { result, isError, json } = await read(id);
      expect(isError).toBe(false);
      expect(json).toMatchObject({ untrusted: true, id, kind: "image", sizeBytes: PNG.length });
      expect(result.content[1]).toEqual({
        type: "image",
        data: PNG.toString("base64"),
        mimeType: "image/png",
      });
      expect(JSON.stringify(result)).not.toContain(attachmentsDir);
      expect(JSON.stringify(result)).not.toContain("/Users/");
    }
  });

  it("returns oversized images and unsupported types as metadata only", async () => {
    const large = await read(ids.large);
    expect(large.json).toMatchObject({
      tooLarge: true,
      sizeBytes: TASK_ARTIFACT_MAX_IMAGE_BYTES + 1,
    });
    expect(large.result.content).toHaveLength(1);
    const zip = await read(ids.zip);
    expect(zip.json).toMatchObject({ unsupportedType: true, name: "bundle.zip" });
    expect(zip.json.text).toBeUndefined();
  });

  it("returns text inline", async () => {
    const { json } = await read(ids.text);
    expect(json).toMatchObject({ kind: "file", text: "hello notes", sizeBytes: 11 });
  });

  it("refuses attachments of another thread and threads outside the scope", async () => {
    expect((await read("owned-00000000-0000-4000-8000-0000000000ff")).json.error.code).toBe(
      "artifact_not_found",
    );
    expect((await read(ids.foreign)).json.error.code).toBe("artifact_unavailable");
    expect((await read(ids.managedForeign)).json.error.code).toBe("artifact_unavailable");
    expect((await read(ids.small, "foreign")).json.error.code).toBe("task_denied");
  });
});
