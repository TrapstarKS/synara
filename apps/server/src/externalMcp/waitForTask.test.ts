import { SynaraWaitedThreadResult } from "@synara/contracts";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { GatewayToolError } from "../agentGateway/toolRuntime.ts";
import {
  gatedExternalMcpWaitState,
  latestExternalMcpWaitState,
  requestedExternalMcpRunId,
  terminalExternalMcpSessionStateForRun,
  waitForExternalMcpTaskState,
} from "./waitForTask.ts";

const inactive = () =>
  Effect.fail(new GatewayToolError("external_credential_inactive", "Integration revoked."));

describe("waitForExternalMcpTaskState", () => {
  it("keeps an explicit null run id unpinned while omission selects the latest turn", () => {
    expect(requestedExternalMcpRunId({}, "turn-latest")).toBe("turn-latest");
    expect(requestedExternalMcpRunId({ runId: null }, "turn-latest")).toBeNull();
    expect(requestedExternalMcpRunId({ runId: "turn-explicit" }, "turn-latest")).toBe(
      "turn-explicit",
    );
  });

  it("parses the blocked wait states as non-terminal results", () => {
    for (const state of ["waiting-for-approval", "waiting-for-user-input"] as const) {
      const result = Schema.decodeUnknownSync(SynaraWaitedThreadResult)({
        threadId: "thread-blocked",
        runId: "turn-blocked",
        state,
        terminal: false,
        timedOut: false,
        summary: null,
        summaryTruncated: false,
        error: null,
        readThread: { tool: "synara_read_thread", arguments: { threadId: "thread-blocked" } },
      });
      expect(result.state).toBe(state);
    }
  });

  it("prefers a durable latest turn over uncorrelated terminal session state", () => {
    const thread = {
      latestTurn: { turnId: "turn-live", state: "running" as const },
      session: { status: "error" },
    };
    expect(latestExternalMcpWaitState(thread)).toEqual({
      runId: "turn-live",
      state: "running",
    });
    expect(terminalExternalMcpSessionStateForRun(thread, null)).toBeNull();
    expect(
      latestExternalMcpWaitState({
        latestTurn: { turnId: "turn-old", state: "completed" },
        session: { status: "error" },
      }),
    ).toEqual({ runId: null, state: "error" });
  });

  it("returns waiting-for-approval immediately", async () => {
    const started = Date.now();
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-blocked",
        runId: "turn-blocked",
        initialState: gatedExternalMcpWaitState(
          { hasPendingApprovals: true, hasPendingUserInput: true },
          "running",
        ),
        timeoutMs: 60_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () => Effect.die("a blocked wait must not poll"),
        } as never,
      }),
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result).toEqual({
      runId: "turn-blocked",
      state: "waiting-for-approval",
      terminal: false,
      timedOut: false,
    });
  });

  it("stops a pinned poll when the running turn reaches an owner gate", async () => {
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-gated-later",
        runId: "turn-gated-later",
        initialState: "running",
        timeoutMs: 60_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () =>
            Effect.succeed({
              existingThreadIds: ["thread-gated-later"],
              turns: [
                { threadId: "thread-gated-later", turnId: "turn-gated-later", state: "running" },
              ],
            }),
        } as never,
        readPendingGates: () => Effect.succeed({ hasPendingUserInput: true }),
      }),
    );
    expect(result).toMatchObject({ state: "waiting-for-user-input", timedOut: false });
  });

  it("derives the gate only for a live latest turn and keeps terminal states unchanged", () => {
    const gates = { hasPendingApprovals: true, session: null };
    expect(
      latestExternalMcpWaitState({ ...gates, latestTurn: { turnId: "t", state: "running" } }),
    ).toEqual({ runId: "t", state: "waiting-for-approval" });
    expect(
      latestExternalMcpWaitState({ ...gates, latestTurn: { turnId: "t", state: "completed" } }),
    ).toEqual({ runId: "t", state: "completed" });
    expect(gatedExternalMcpWaitState({ hasPendingApprovals: true }, "error")).toBe("error");
  });

  it("terminal unchanged", async () => {
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-terminal",
        runId: "turn-terminal",
        initialState: "completed",
        timeoutMs: 60_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () => Effect.die("terminal waits must not poll"),
        } as never,
        readPendingGates: () => Effect.die("terminal waits must not read gates"),
      }),
    );
    expect(result).toEqual({
      runId: "turn-terminal",
      state: "completed",
      terminal: true,
      timedOut: false,
    });
  });

  it("waits for a latest turn that appears after the thread projection", async () => {
    let latestReads = 0;
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-projection-lag",
        runId: null,
        initialState: "pending",
        timeoutMs: 1_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () => Effect.die("resolved terminal turns must not poll again"),
        } as never,
        resolveLatestTurn: () => {
          latestReads += 1;
          return Effect.succeed({ runId: "turn-projected-later", state: "completed" as const });
        },
      }),
    );
    expect(latestReads).toBe(1);
    expect(result).toMatchObject({
      runId: "turn-projected-later",
      state: "completed",
      terminal: true,
      timedOut: false,
    });
  });

  it("returns a terminal startup failure even when no turn id was projected", async () => {
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-startup-failed",
        runId: null,
        initialState: "pending",
        timeoutMs: 1_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () => Effect.die("a terminal session must not poll turns"),
        } as never,
        resolveLatestTurn: () => Effect.succeed({ runId: null, state: "error" as const }),
      }),
    );
    expect(result).toMatchObject({
      runId: null,
      state: "error",
      terminal: true,
      timedOut: false,
    });
  });

  it("uses session terminal state only before a run is projected", () => {
    const thread = {
      latestTurn: { turnId: "turn-live", state: "running" as const },
      session: { status: "error" },
    };
    expect(terminalExternalMcpSessionStateForRun(thread, "turn-live")).toBeNull();
    expect(
      terminalExternalMcpSessionStateForRun(
        { latestTurn: null, session: { status: "error" } },
        null,
      ),
    ).toBe("error");
  });

  it("keeps a completed pinned turn authoritative when a later session fails before a new turn", async () => {
    const result = await Effect.runPromise(
      waitForExternalMcpTaskState({
        threadId: "thread-historical-run",
        runId: "turn-historical",
        initialState: "pending",
        timeoutMs: 1_000,
        assertActive: () => Effect.void,
        projectionTurns: {
          getManyWaitSnapshot: () =>
            Effect.succeed({
              existingThreadIds: ["thread-historical-run"],
              turns: [
                {
                  threadId: "thread-historical-run",
                  turnId: "turn-historical",
                  state: "completed",
                },
              ],
            }),
        } as never,
      }),
    );
    expect(result).toMatchObject({
      runId: "turn-historical",
      state: "completed",
      terminal: true,
      timedOut: false,
    });
  });

  it("rejects revocation that occurs while a running wait is asleep", async () => {
    let snapshotReads = 0;
    const exit = await Effect.runPromiseExit(
      waitForExternalMcpTaskState({
        threadId: "thread-running-revoked",
        runId: "turn-running-revoked",
        initialState: "running",
        timeoutMs: 1,
        assertActive: inactive,
        projectionTurns: {
          getManyWaitSnapshot: () => {
            snapshotReads += 1;
            return Effect.succeed({ existingThreadIds: [], turns: [] });
          },
        } as never,
      }),
    );
    expect(exit._tag).toBe("Failure");
    expect(snapshotReads).toBe(0);
    expect(String(exit)).toContain("Integration revoked");
  });

  it("checks revocation even when the observed task is already terminal", async () => {
    const exit = await Effect.runPromiseExit(
      waitForExternalMcpTaskState({
        threadId: "thread-terminal-revoked",
        runId: "turn-terminal-revoked",
        initialState: "completed",
        timeoutMs: 60_000,
        assertActive: inactive,
        projectionTurns: {
          getManyWaitSnapshot: () => Effect.die("terminal waits must not poll"),
        } as never,
      }),
    );
    expect(exit._tag).toBe("Failure");
    expect(String(exit)).toContain("Integration revoked");
  });
});
