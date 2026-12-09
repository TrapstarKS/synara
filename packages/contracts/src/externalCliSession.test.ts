import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { ExternalCliSession, ExternalCliSessionStreamEvent } from "./externalCliSession";
import { WsExternalCliSessionRpcGroup } from "./rpc";
import { WS_METHODS } from "./ws";

const decode = Schema.decodeUnknownExit(ExternalCliSession);

const session = {
  id: "a".repeat(64),
  provider: "claude",
  state: "working",
  lastWriteAt: "2026-12-08T10:00:00.000Z",
  startedAt: "2026-12-08T09:00:00.000Z",
  projectLabel: "synara",
};

describe("ExternalCliSession", () => {
  it("accepts metadata with an optional basename label", () => {
    expect(decode(session)._tag).toBe("Success");
    const { projectLabel: _, ...withoutLabel } = session;
    expect(decode(withoutLabel)._tag).toBe("Success");
  });

  it("no free text besides projectLabel", () => {
    for (const extra of [
      { title: "fix the bug" },
      { lastMessage: "secret prompt" },
      { path: "/Users/me/project" },
      { cwd: "/Users/me/project" },
    ]) {
      expect(decode({ ...session, ...extra })._tag).toBe("Failure");
    }
    expect(
      Schema.decodeUnknownExit(ExternalCliSessionStreamEvent)({
        type: "snapshot",
        sessions: [{ ...session, prompt: "hi" }],
      })._tag,
    ).toBe("Failure");
  });

  it("keeps the id a hash and the label a basename", () => {
    expect(decode({ ...session, id: "/Users/me/.claude/x.jsonl" })._tag).toBe("Failure");
    expect(decode({ ...session, projectLabel: "/Users/me/project" })._tag).toBe("Failure");
    expect(decode({ ...session, projectLabel: "a\\b" })._tag).toBe("Failure");
    expect(decode({ ...session, projectLabel: "" })._tag).toBe("Failure");
    expect(decode({ ...session, provider: "cursor" })._tag).toBe("Failure");
    expect(decode({ ...session, state: "idle" })._tag).toBe("Failure");
  });

  it("registers the list and subscribe RPCs", () => {
    expect(WsExternalCliSessionRpcGroup.requests.has(WS_METHODS.externalCliSessionsList)).toBe(
      true,
    );
    expect(WsExternalCliSessionRpcGroup.requests.has(WS_METHODS.subscribeExternalCliSessions)).toBe(
      true,
    );
  });
});
