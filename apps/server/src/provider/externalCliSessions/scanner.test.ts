import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import nodePath from "node:path";

import { Schema } from "effect";
import { ExternalCliSession } from "@synara/contracts";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import type { TranscriptRoot } from "../../transcriptUsage";
import {
  lastEventOfTail,
  makeExternalCliSessionScanner,
  nativeSessionId,
  ownedSessionIdsFromBindings,
  TAIL_BYTES,
} from "./scanner";

const MINUTE_MS = 60_000;
let tempRoot: string;
let claudeRoot: string;
let codexRoot: string;
let roots: ReadonlyArray<TranscriptRoot>;
const none = new Set<string>();

const claudeLine = (at: number, extra: Record<string, unknown>) =>
  JSON.stringify({ timestamp: new Date(at).toISOString(), cwd: "/home/u/my-project", ...extra });

async function writeTranscript(path: string, lines: ReadonlyArray<string>, mtime: number) {
  await fs.mkdir(nodePath.dirname(path), { recursive: true });
  await fs.writeFile(path, lines.join("\n") + "\n");
  await fs.utimes(path, mtime / 1000, mtime / 1000);
}

beforeEach(async () => {
  tempRoot ??= await fs.mkdtemp(nodePath.join(os.tmpdir(), "external-cli-scanner-"));
  const run = await fs.mkdtemp(nodePath.join(tempRoot, "run-"));
  claudeRoot = nodePath.join(run, "claude", "projects");
  codexRoot = nodePath.join(run, "codex", "sessions");
  roots = [
    { provider: "claudeAgent", path: claudeRoot },
    { provider: "codex", path: codexRoot },
  ];
});

afterAll(async () => {
  if (tempRoot) await fs.rm(tempRoot, { recursive: true, force: true });
});

describe("makeExternalCliSessionScanner", () => {
  it("lists live sessions with metadata only", async () => {
    const now = Date.now();
    const claudePath = nodePath.join(claudeRoot, "-home-u-my-project", "abc.jsonl");
    await writeTranscript(
      claudePath,
      [
        claudeLine(now - 2 * MINUTE_MS, { type: "user", message: { content: "secret prompt" } }),
        claudeLine(now - MINUTE_MS, {
          type: "assistant",
          message: { content: [{ type: "tool_use", name: "Bash" }] },
        }),
      ],
      now - MINUTE_MS,
    );
    const codexPath = nodePath.join(codexRoot, "2026", "12", "08", "rollout-x-t1.jsonl");
    await writeTranscript(
      codexPath,
      [
        JSON.stringify({
          timestamp: new Date(now - 4 * MINUTE_MS).toISOString(),
          type: "event_msg",
          payload: { type: "task_complete", last_agent_message: "secret answer" },
        }),
      ],
      now - 4 * MINUTE_MS,
    );

    const sessions = await makeExternalCliSessionScanner(roots).scan({
      now,
      ownedSessionIds: none,
    });

    const byProvider = Object.fromEntries(sessions.map((session) => [session.provider, session]));
    expect(byProvider.claude).toMatchObject({
      id: createHash("sha256").update(claudePath).digest("hex"),
      state: "working",
      projectLabel: "my-project",
    });
    expect(byProvider.codex).toMatchObject({ state: "done" });
    for (const session of sessions) {
      expect(() => Schema.decodeUnknownSync(ExternalCliSession)(session)).not.toThrow();
    }
    const json = JSON.stringify(sessions);
    expect(json).not.toContain("secret");
    expect(json).not.toContain(claudeRoot);
  });

  it("survives a truncated jsonl and uses the last complete event", async () => {
    const now = Date.now();
    const path = nodePath.join(claudeRoot, "p", "trunc.jsonl");
    await fs.mkdir(nodePath.dirname(path), { recursive: true });
    await fs.writeFile(
      path,
      claudeLine(now - MINUTE_MS, { type: "user" }) + '\n{"type":"assistant","timest',
    );
    const sessions = await makeExternalCliSessionScanner(roots).scan({
      now,
      ownedSessionIds: none,
    });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.state).toBe("working");
  });

  it("drops a deleted session and skips Synara's own sessions", async () => {
    const now = Date.now();
    const scanner = makeExternalCliSessionScanner(roots);
    const mine = nodePath.join(codexRoot, "rollout-2026-12-08-owned-thread.jsonl");
    const theirs = nodePath.join(claudeRoot, "p", "theirs.jsonl");
    const line = [claudeLine(now, { type: "user" })];
    await writeTranscript(theirs, line, now);
    await writeTranscript(
      mine,
      [JSON.stringify({ timestamp: new Date(now).toISOString(), type: "turn_context" })],
      now,
    );
    const owned = ownedSessionIdsFromBindings([
      { resumeCursor: { threadId: "owned-thread" } } as never,
    ]);

    expect(await scanner.scan({ now, ownedSessionIds: owned })).toHaveLength(1);
    expect(await scanner.scan({ now, ownedSessionIds: none })).toHaveLength(2);
    await fs.rm(theirs);
    const after = await scanner.scan({ now, ownedSessionIds: owned });
    expect(after).toHaveLength(0);
  });

  it("leaves out files older than the live window", async () => {
    const now = Date.now();
    const old = now - 31 * MINUTE_MS;
    await writeTranscript(
      nodePath.join(claudeRoot, "p", "old.jsonl"),
      [claudeLine(old, { type: "user" })],
      old,
    );
    expect(await makeExternalCliSessionScanner(roots).scan({ now, ownedSessionIds: none })).toEqual(
      [],
    );
  });
});

describe("lastEventOfTail", () => {
  it("skips a cut first line and Codex token counts", () => {
    const at = "2026-12-08T12:00:00.000Z";
    const text = [
      'ial":"cut by the tail window"}',
      JSON.stringify({ timestamp: at, type: "response_item", payload: { type: "function_call" } }),
      JSON.stringify({ timestamp: at, type: "event_msg", payload: { type: "token_count" } }),
    ].join("\n");
    expect(lastEventOfTail("codex", text).lastEvent).toEqual({
      kind: "tool-pending",
      at: Date.parse(at),
    });
    expect(TAIL_BYTES).toBe(64 * 1024);
  });
});

describe("nativeSessionId", () => {
  it("takes the Claude stem and the Codex thread UUID from the file name", () => {
    expect(nativeSessionId("claude", "/x/-home-app/abc-123.jsonl")).toBe("abc-123");
    expect(
      nativeSessionId(
        "codex",
        "/x/2026/12/08/rollout-2026-12-08T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl",
      ),
    ).toBe("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b");
    expect(nativeSessionId("codex", "/x/rollout-no-id.jsonl")).toBeUndefined();
  });
});
