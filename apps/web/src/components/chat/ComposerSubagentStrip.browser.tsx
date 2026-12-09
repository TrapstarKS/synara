import "../../index.css";
import { ThreadId } from "@synara/contracts";
import { page, userEvent } from "vitest/browser";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { buildSubagentTooltipModel } from "../../lib/subagentPresentation";
import { ComposerColumnFrame } from "./ComposerColumnFrame";
import { ComposerSubagentStrip } from "./ComposerSubagentStrip";
import type { ComposerSubagentStripItem } from "./ComposerSubagentStrip.logic";

// Spy on the builder so the test can prove the tooltip content is built on open only.
vi.mock("../../lib/subagentPresentation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/subagentPresentation")>();
  return { ...actual, buildSubagentTooltipModel: vi.fn(actual.buildSubagentTooltipModel) };
});

const builder = vi.mocked(buildSubagentTooltipModel);

const baseItem: ComposerSubagentStripItem = {
  kind: "subagent",
  key: "task-1",
  threadId: ThreadId.makeUnsafe("child-thread"),
  providerThreadId: "task-1",
  primaryLabel: "Scout",
  fullLabel: "Scout: audit the tooltip",
  role: null,
  modelLabel: undefined,
  provider: "claudeAgent",
  model: "claude-opus-5-5",
  effortLabel: "High",
  statusLabel: "Running",
  statusKind: "running",
  latestUpdate: "Reading **SubagentTooltipContent.tsx**",
  isActive: true,
  isViewed: false,
  isBackground: false,
  accentColor: "#888",
};

function Strip({
  item,
  onOpenThread = () => {},
}: {
  item: ComposerSubagentStripItem;
  onOpenThread?: (threadId: ThreadId) => void;
}) {
  return (
    <ComposerColumnFrame>
      <ComposerSubagentStrip
        items={[item]}
        compact={false}
        onCompactChange={() => {}}
        onOpenThread={onOpenThread}
      />
    </ComposerColumnFrame>
  );
}

const popup = () => document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]');
const trigger = () => page.getByRole("button", { name: /Scout/ });

beforeEach(() => {
  builder.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
});

it("shows provider, model, effort, status and activity on hover", async () => {
  const screen = await render(<Strip item={baseItem} />);
  try {
    await trigger().hover();
    await expect.poll(() => popup()?.textContent ?? "").toContain("Last activity");
    const text = popup()!.textContent!;
    for (const part of [
      "Scout: audit the tooltip",
      "Provider",
      "Claude",
      "Model",
      "claude-opus-5-5",
      "Effort",
      "High",
      "Status",
      "Running",
      "Reading SubagentTooltipContent.tsx",
    ]) {
      expect(text).toContain(part);
    }
  } finally {
    await screen.unmount();
  }
});

it("opens on keyboard focus", async () => {
  const screen = await render(<Strip item={baseItem} />);
  try {
    // Tab until the row trigger has keyboard focus (focus-visible is what opens it).
    const row = trigger().element();
    for (let i = 0; i < 8 && document.activeElement !== row; i++) await userEvent.tab();
    expect(document.activeElement).toBe(row);
    await expect.poll(() => popup()?.textContent ?? "").toContain("claude-opus-5-5");
  } finally {
    await screen.unmount();
  }
});

it("does not build tooltip content for streaming updates while closed", async () => {
  const screen = await render(<Strip item={baseItem} />);
  try {
    for (let token = 1; token <= 20; token++) {
      await screen.rerender(<Strip item={{ ...baseItem, latestUpdate: `Streaming ${token}` }} />);
    }
    await expect.element(page.getByText("Scout", { exact: true })).toBeVisible();
    expect(popup()).toBeNull();
    expect(builder).not.toHaveBeenCalled();

    // Opening builds it once from the latest streamed state.
    await trigger().hover();
    await expect.poll(() => popup()?.textContent ?? "").toContain("Streaming 20");
    expect(builder).toHaveBeenCalled();
    expect(builder).toHaveBeenLastCalledWith(
      expect.objectContaining({ latestUpdate: "Streaming 20" }),
    );
  } finally {
    await screen.unmount();
  }
});

it("shows a worker waiting for approval and opens it on click", async () => {
  const onOpenThread = vi.fn();
  const screen = await render(
    <Strip
      item={{ ...baseItem, statusLabel: "Waiting for approval", isWaitingForApproval: true }}
      onOpenThread={onOpenThread}
    />,
  );
  try {
    const row = document.querySelector('[data-testid="composer-subagent-row"]');
    expect(row?.getAttribute("data-waiting-for-approval")).toBe("true");
    await expect.element(page.getByText("Waiting for approval")).toBeVisible();
    await trigger().click();
    expect(onOpenThread).toHaveBeenCalledWith("child-thread");
  } finally {
    await screen.unmount();
  }
});
