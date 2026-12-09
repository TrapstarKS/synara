import { describe, expect, it } from "vitest";

import {
  LOCAL_THREAD_CONTROLS,
  PEER_ALLOWED_THREAD_COMMAND_TYPES,
  PEER_THREAD_CONTROL_REQUIREMENTS,
  PEER_THREAD_CONTROLS,
  PEER_WS_METHOD_ACCESS,
  type PeerMethodAccess,
} from "./peerSessionPolicy";

describe("peer thread controls (D8)", () => {
  it("shows every control on a local chat", () => {
    expect(Object.values(LOCAL_THREAD_CONTROLS).every(Boolean)).toBe(true);
  });

  it("hides terminal, files, editor, browser, Git writes, PR, handoff, fork and pins on a peer", () => {
    expect(PEER_THREAD_CONTROLS).toEqual({
      terminal: false,
      files: false,
      editor: false,
      browserPanel: false,
      gitWrite: false,
      pullRequest: false,
      handoff: false,
      fork: false,
      pins: false,
    });
  });

  it("derives each hidden control from a denied method, a denied command or local-only use", () => {
    for (const [control, requirement] of Object.entries(PEER_THREAD_CONTROL_REQUIREMENTS)) {
      const localOnly = "localOnly" in requirement && requirement.localOnly === true;
      const methodAccess: Readonly<Record<string, PeerMethodAccess>> = PEER_WS_METHOD_ACCESS;
      const deniedMethod = requirement.methods.some((method) => methodAccess[method] !== "allow");
      const deniedCommand = requirement.commands.some(
        (type) => !PEER_ALLOWED_THREAD_COMMAND_TYPES.has(type),
      );
      expect(localOnly || deniedMethod || deniedCommand, control).toBe(true);
    }
  });

  it("keeps the read-only diff methods available to a peer", () => {
    expect(PEER_WS_METHOD_ACCESS.gitStatus).toBe("allow");
    expect(PEER_WS_METHOD_ACCESS.gitReadWorkingTreeDiff).toBe("allow");
  });
});
