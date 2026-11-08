import { describe, expect, it } from "vitest";

import {
  createUnreadOverlayBitmap,
  describeUnreadOverlay,
  resolveDesktopWindowTitle,
} from "./windowIdentity";

describe("resolveDesktopWindowTitle", () => {
  it("names the computer after the app", () => {
    expect(resolveDesktopWindowTitle("Synara", "Synara — MacBook Pro")).toBe(
      "Synara — MacBook Pro",
    );
  });

  it("keeps the desktop app name even when the page claims another", () => {
    expect(resolveDesktopWindowTitle("Synara Beta", "Evil — PC Windows")).toBe(
      "Synara Beta — PC Windows",
    );
  });

  it("falls back to the app name without a computer", () => {
    expect(resolveDesktopWindowTitle("Synara", "Synara")).toBe("Synara");
    expect(resolveDesktopWindowTitle("Synara", "Synara —  \n ")).toBe("Synara");
    expect(resolveDesktopWindowTitle("Synara", "Anything else")).toBe("Synara");
  });

  it("strips control characters and bounds the host label", () => {
    expect(resolveDesktopWindowTitle("Synara", "Synara — PC\u0000\u001b Win")).toBe(
      "Synara — PC Win",
    );
    expect(resolveDesktopWindowTitle("Synara", `Synara — ${"x".repeat(500)}`)).toHaveLength(
      "Synara — ".length + 100,
    );
  });
});

describe("unread overlay", () => {
  it("draws an opaque center and transparent corners", () => {
    const size = 16;
    const bitmap = createUnreadOverlayBitmap(size);
    expect(bitmap).toHaveLength(size * size * 4);
    const alphaAt = (x: number, y: number) => bitmap[(y * size + x) * 4 + 3];
    expect(alphaAt(8, 8)).toBe(255);
    expect(alphaAt(0, 0)).toBe(0);
  });

  it("describes the count", () => {
    expect(describeUnreadOverlay(1)).toBe("1 unread notification");
    expect(describeUnreadOverlay(3)).toBe("3 unread notifications");
  });
});
