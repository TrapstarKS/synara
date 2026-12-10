import type { ModelSelection, ServerGenerateThreadRecapInput } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { resolveThreadRecapRequest } from "./threadRecapRequest";

const request = (overrides: Partial<ServerGenerateThreadRecapInput> = {}) =>
  ({ newMaterial: "The user asked for a fix.", ...overrides }) as ServerGenerateThreadRecapInput;

const claude = {
  provider: "claudeAgent",
  instanceId: "claude_work",
  model: "claude-sonnet-5-5",
} as ModelSelection;
const thread = { cwd: "/Users/owner/repo", modelSelection: claude };

describe("resolveThreadRecapRequest", () => {
  it("runs a peer's recap from the thread's own folder and model, ignoring what it sent", () => {
    const resolved = resolveThreadRecapRequest({
      role: "peer",
      thread,
      request: request({
        threadId: "thread-1" as never,
        cwd: "C:\\peer\\elsewhere",
        codexHomePath: "C:\\peer\\codex",
        providerOptions: { claudeAgent: { binaryPath: "C:\\peer\\evil.exe" } } as never,
        textGenerationModel: "attacker-model",
        textGenerationModelSelection: { provider: "codex", model: "gpt-x" } as ModelSelection,
      }),
    });
    expect(resolved).toEqual({
      cwd: "/Users/owner/repo",
      codexHomePath: undefined,
      routingInput: {
        textGenerationModel: undefined,
        textGenerationModelSelection: claude,
        providerOptions: undefined,
      },
    });
  });

  it("uses the configured text-generation model for a thread whose driver cannot generate", () => {
    const resolved = resolveThreadRecapRequest({
      role: "peer",
      thread: { cwd: "/repo", modelSelection: { provider: "devin", model: "x" } as ModelSelection },
      request: request({ threadId: "thread-1" as never }),
    });
    expect(resolved?.routingInput.textGenerationModelSelection).toBeUndefined();
  });

  it("refuses a peer's recap without a thread of this computer", () => {
    expect(
      resolveThreadRecapRequest({
        role: "peer",
        thread: undefined,
        request: request({ cwd: "/x" }),
      }),
    ).toBeNull();
  });

  it("keeps an owner window's own folder, account and options", () => {
    const selection = { provider: "codex", model: "gpt-x" } as ModelSelection;
    const resolved = resolveThreadRecapRequest({
      role: "owner",
      thread: undefined,
      request: request({
        cwd: "/Users/owner/repo",
        codexHomePath: "/Users/owner/.codex",
        textGenerationModelSelection: selection,
      }),
    });
    expect(resolved).toEqual({
      cwd: "/Users/owner/repo",
      codexHomePath: "/Users/owner/.codex",
      routingInput: {
        textGenerationModel: undefined,
        textGenerationModelSelection: selection,
        providerOptions: undefined,
      },
    });
  });

  it("lets an owner window name only a thread", () => {
    expect(
      resolveThreadRecapRequest({
        role: "owner",
        thread,
        request: request({ threadId: "t" as never }),
      })?.cwd,
    ).toBe("/Users/owner/repo");
  });
});
