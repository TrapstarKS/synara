import { describe, expect, it } from "vitest";
import { resolveThreadRowProjectGlyph } from "./ProjectSidebarIcon";

const local = {
  kind: "project" as const,
  cwd: "/Users/me/synara",
  remoteName: "synara",
  appearance: null,
};

describe("resolveThreadRowProjectGlyph", () => {
  it("uses the project itself on this computer", () => {
    expect(
      resolveThreadRowProjectGlyph({ project: local, foreign: false, localProjects: [] }),
    ).toEqual({ cwd: "/Users/me/synara", appearance: null, logo: true });
  });

  it("borrows the logo of this computer's project of the same repository", () => {
    const peer = { ...local, cwd: "C:\\code\\Synara", remoteName: "Synara" };
    expect(
      resolveThreadRowProjectGlyph({ project: peer, foreign: true, localProjects: [local] }),
    ).toEqual({ cwd: "/Users/me/synara", appearance: null, logo: true });
  });

  it("keeps the other computer's own emoji over the local one", () => {
    const peer = { ...local, cwd: "/peer/synara", appearance: { kind: "emoji", emoji: "🚀" } };
    const glyph = resolveThreadRowProjectGlyph({
      project: peer as never,
      foreign: true,
      localProjects: [{ ...local, appearance: { kind: "emoji", emoji: "🐢" } } as never],
    });
    expect(glyph?.appearance).toEqual({ kind: "emoji", emoji: "🚀" });
  });

  it("never reads another computer's path as a local favicon", () => {
    const peer = { ...local, cwd: "/peer/kiu", remoteName: "KiuStudio" };
    expect(
      resolveThreadRowProjectGlyph({ project: peer, foreign: true, localProjects: [local] }),
    ).toEqual({ cwd: "/peer/kiu", appearance: null, logo: false });
  });

  it("does not match chats by name", () => {
    const chat = { ...local, kind: "chat" as const, remoteName: "Home" };
    expect(
      resolveThreadRowProjectGlyph({
        project: chat,
        foreign: true,
        localProjects: [{ ...chat, cwd: "/Users/me" }],
      })?.logo,
    ).toBe(false);
  });
});
