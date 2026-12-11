import { describe, expect, it } from "vitest";

import { hasUnseenCompletion } from "../../components/Sidebar.logic";
import { peerSeenAt } from "./peerThreadActions";

describe("peerSeenAt", () => {
  const completedAt = "2026-12-10T12:00:30.000Z";

  it("raises a read stamped by a clock behind the owner to the completion it reads", () => {
    const seenAt = peerSeenAt("2026-12-10T12:00:20.000Z", completedAt);
    expect(seenAt).toBe(completedAt);
    expect(
      hasUnseenCompletion({ latestTurn: { completedAt } as never, lastVisitedAt: seenAt }),
    ).toBe(false);
  });

  it("keeps a read that is already after the completion", () => {
    expect(peerSeenAt("2026-12-10T12:01:00.000Z", completedAt)).toBe("2026-12-10T12:01:00.000Z");
  });

  it("keeps the read when the completion is unknown", () => {
    expect(peerSeenAt("2026-12-10T12:00:20.000Z", null)).toBe("2026-12-10T12:00:20.000Z");
    expect(peerSeenAt("2026-12-10T12:00:20.000Z", "not a date")).toBe("2026-12-10T12:00:20.000Z");
  });
});
