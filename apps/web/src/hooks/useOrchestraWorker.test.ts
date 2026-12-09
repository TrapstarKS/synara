import type { ModelSelection } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { resolveOrchestraWorker } from "./useOrchestraWorker";

const serverWorker = { provider: "codex", model: "gpt-5.4" } as ModelSelection;
const draftWorker = { provider: "claudeAgent", model: "claude-opus-5-5" } as ModelSelection;

describe("resolveOrchestraWorker", () => {
  it("server value wins on load", () => {
    expect(
      resolveOrchestraWorker({
        supported: true,
        serverThread: { orchestraWorker: serverWorker },
        draftThread: { orchestraWorker: draftWorker },
      }),
    ).toEqual({ status: "ready", source: "server", value: serverWorker });
    // A server thread with the worker off still beats a leftover draft value.
    expect(
      resolveOrchestraWorker({
        supported: true,
        serverThread: { orchestraWorker: null },
        draftThread: { orchestraWorker: draftWorker },
      }),
    ).toEqual({ status: "ready", source: "server", value: null });
  });

  it("uses the draft before the thread exists", () => {
    expect(
      resolveOrchestraWorker({
        supported: true,
        serverThread: undefined,
        draftThread: { orchestraWorker: draftWorker },
      }),
    ).toEqual({ status: "ready", source: "draft", value: draftWorker });
  });

  it("is unsupported when the server lacks the capability", () => {
    expect(
      resolveOrchestraWorker({
        supported: false,
        serverThread: { orchestraWorker: serverWorker },
        draftThread: undefined,
      }),
    ).toEqual({ status: "unsupported" });
  });
});
