import "../../index.css";

import { TurnId, type TodoResult } from "@synara/contracts";
import { page } from "vitest/browser";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";

import { TaskRecordedResult } from "./TaskAgentPanel";

const UNSAFE_SUMMARY = [
  "<script>window.__taskResultRan = true</script>",
  "**bold** and [a link](https://example.com)",
  '<img src="x" onerror="window.__taskResultRan = true">',
].join("\n");

function makeResult(summary: string): TodoResult {
  return { summary, turnId: TurnId.makeUnsafe("turn-1"), recordedAt: "2026-12-08T10:30:00.000Z" };
}

describe("TaskRecordedResult", () => {
  afterEach(() => {
    delete (window as { __taskResultRan?: boolean }).__taskResultRan;
    document.body.innerHTML = "";
  });

  it("shows recorded result escaped", async () => {
    const screen = await render(<TaskRecordedResult result={makeResult(UNSAFE_SUMMARY)} />);
    try {
      const body = page.getByText("<script>", { exact: false });
      await expect.element(body).toBeVisible();
      const element = body.element();
      // The summary is one text node: no markdown, link, image, or script element made it in.
      expect(element.textContent).toBe(UNSAFE_SUMMARY);
      expect(element.children).toHaveLength(0);
      expect(screen.container.querySelector("script, img, a, strong")).toBeNull();
      expect((window as { __taskResultRan?: boolean }).__taskResultRan).toBeUndefined();
      const time = screen.container.querySelector("time");
      expect(time?.getAttribute("dateTime")).toBe("2026-12-08T10:30:00.000Z");
    } finally {
      await screen.unmount();
    }
  });

  it("renders nothing without a result", async () => {
    const screen = await render(
      <div data-testid="host">
        <TaskRecordedResult result={null} />
        <TaskRecordedResult result={undefined} />
        <TaskRecordedResult result={makeResult("   ")} />
      </div>,
    );
    try {
      await expect.element(page.getByTestId("host")).toBeInTheDocument();
      expect(page.getByTestId("host").element().childElementCount).toBe(0);
    } finally {
      await screen.unmount();
    }
  });
});
