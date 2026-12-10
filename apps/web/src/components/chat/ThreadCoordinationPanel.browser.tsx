import "../../index.css";
import { ThreadId, TurnId, type ThreadCoordinationListResult } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { page } from "vitest/browser";
import { ThreadCoordinationPanelContent } from "./ThreadCoordinationPanel";
import { ENVIRONMENT_DOCKED_CONTENT_INSET_PX } from "./environment/EnvironmentPanel";
import { SidePanelOverlay } from "./SidePanelOverlay";
import { useAsyncUserInputDraftStore } from "./asyncUserInputDraftStore";
import { useWaitCardCollapsedStore } from "../../waitCardCollapsedStore";

const threadId = ThreadId.makeUnsafe("coordinator-ui");
const childId = ThreadId.makeUnsafe("executor-ui");
const data: ThreadCoordinationListResult = {
  waits: [
    {
      waitId: "wait-ui",
      threadId,
      createdAt: "2026-10-01T10:00:00.000Z",
      state: "waiting",
      cancellable: true,
      targets: [
        {
          threadId: childId,
          title: "Review the queue and cancellation paths",
          provider: "codex",
          runId: null,
          messageId: null,
          state: "question",
        },
        {
          threadId: ThreadId.makeUnsafe("tests-ui"),
          title: "Run focused tests",
          provider: "claudeAgent",
          runId: null,
          messageId: null,
          state: "completed",
        },
      ],
    },
  ],
  questions: [
    {
      questionId: "question-ui",
      waitId: "wait-ui",
      coordinatorThreadId: threadId,
      executorThreadId: childId,
      executorTurnId: TurnId.makeUnsafe("executor-ask-run"),
      question: "Should this change also ship in Stable?",
      state: "human",
      answer: null,
      escalationReason: "The release scope needs your decision.",
      createdAt: "2026-10-01T10:00:00.000Z",
      updatedAt: "2026-10-01T10:00:00.000Z",
    },
  ],
  hasMore: false,
};

describe("ThreadCoordinationPanel", () => {
  afterEach(() => {
    useAsyncUserInputDraftStore.setState({ drafts: {}, inFlight: new Set() });
    useWaitCardCollapsedStore.setState(useWaitCardCollapsedStore.getInitialState(), true);
  });

  it("shows exact task progress, opens the selected thread and prevents duplicate cancellation", async () => {
    let accept!: () => void;
    const onCancel = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          accept = resolve;
        }),
    );
    const onOpenThread = vi.fn();
    const screen = await render(
      <ThreadCoordinationPanelContent
        data={{ ...data, questions: [] }}
        threadId={threadId}
        onOpenThread={onOpenThread}
        onCancel={onCancel}
        onAnswer={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("1/2 finished")).toBeVisible();
    await expect
      .element(screen.getByText("Waiting for coordinator", { exact: true }))
      .toBeVisible();
    await screen
      .getByRole("button", { name: "Open thread: Review the queue and cancellation paths" })
      .click();
    expect(onOpenThread).toHaveBeenCalledExactlyOnceWith(childId);
    await screen.getByRole("button", { name: "Cancel wait", exact: true }).click();
    await expect.element(screen.getByRole("button", { name: "Cancelling…" })).toBeDisabled();
    expect(onCancel).toHaveBeenCalledExactlyOnceWith("wait-ui");
    accept();
    await expect
      .element(screen.getByRole("button", { name: "Cancel wait", exact: true }))
      .toBeEnabled();
  });

  it("keeps a collapsed wait card collapsed after leaving the thread, and forgets settled waits", async () => {
    const props = {
      data: { ...data, questions: [] },
      onOpenThread: vi.fn(),
      onCancel: vi.fn(),
      onAnswer: vi.fn(),
    };
    const first = await render(<ThreadCoordinationPanelContent {...props} threadId={threadId} />);
    await expect.element(first.getByText("Run focused tests")).toBeVisible();
    await first.getByText("1/2 finished").click();
    await expect.element(first.getByText("Run focused tests")).not.toBeInTheDocument();
    await first.unmount();

    // Coming back to the thread restores the collapsed card instead of expanding it.
    const again = await render(<ThreadCoordinationPanelContent {...props} threadId={threadId} />);
    await expect.element(again.getByText("1/2 finished")).toBeVisible();
    await expect.element(again.getByText("Run focused tests")).not.toBeInTheDocument();
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({
      [threadId]: ["wait-ui"],
    });

    // Another thread's wait with the same id is unaffected, and expanding is remembered too.
    await again.getByText("1/2 finished").click();
    await expect.element(again.getByText("Run focused tests")).toBeVisible();
    expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({});

    // Once the wait settles, its remembered state is dropped.
    await again.getByText("1/2 finished").click();
    await again.rerender(
      <ThreadCoordinationPanelContent
        {...props}
        data={{ ...props.data, waits: [] }}
        threadId={threadId}
      />,
    );
    await vi.waitFor(() =>
      expect(useWaitCardCollapsedStore.getState().collapsedWaitIdsByThreadId).toEqual({}),
    );
  });

  it("shows a re-delegated thread once with a count of distinct threads", async () => {
    const [first, done] = data.waits[0]!.targets;
    const screen = await render(
      <ThreadCoordinationPanelContent
        data={{
          ...data,
          questions: [],
          waits: [
            {
              ...data.waits[0]!,
              targets: [
                { ...first!, state: "pending", messageId: "m1" as never },
                { ...first!, state: "running", messageId: "m2" as never },
                { ...first!, state: "queued", messageId: "m3" as never },
                done!,
              ],
            },
          ],
        }}
        threadId={threadId}
        onOpenThread={vi.fn()}
        onCancel={vi.fn()}
        onAnswer={vi.fn()}
      />,
    );
    await expect.element(screen.getByText("1/2 finished")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: /^Open thread: / })).toHaveLength(2);
    await expect.element(screen.getByText("Queued", { exact: true })).toBeVisible();
  });

  it("shows a waited-on child blocked on approval in the wait header and its row", async () => {
    const [blockedTarget, doneTarget] = data.waits[0]!.targets;
    const screen = await render(
      <ThreadCoordinationPanelContent
        data={{
          ...data,
          questions: [],
          waits: [
            { ...data.waits[0]!, targets: [{ ...blockedTarget!, state: "approval" }, doneTarget!] },
          ],
        }}
        threadId={threadId}
        onOpenThread={vi.fn()}
        onCancel={vi.fn()}
        onAnswer={vi.fn()}
      />,
    );
    await expect
      .element(screen.getByRole("status"))
      .toHaveTextContent("Child blocked: Review the queue and cancellation paths needs approval");
    await expect.element(screen.getByText("Needs approval", { exact: true })).toBeVisible();
  });

  it("keeps the user's answer after a rejected send and never presents it as accepted", async () => {
    const onAnswer = vi.fn().mockRejectedValue(new Error("This question was cancelled."));
    const screen = await render(
      <ThreadCoordinationPanelContent
        data={data}
        threadId={threadId}
        onOpenThread={vi.fn()}
        onCancel={vi.fn()}
        onAnswer={onAnswer}
      />,
    );
    await expect
      .element(screen.getByRole("form", { name: "Questions from delegated task" }))
      .toBeVisible();
    await screen.getByRole("textbox").fill("Beta first, keep Stable unchanged.");
    await screen.getByRole("button", { name: "Send answer", exact: true }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("This question was cancelled.");
    await expect
      .element(screen.getByRole("textbox"))
      .toHaveValue("Beta first, keep Stable unchanged.");
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(
      "question-ui",
      "Beta first, keep Stable unchanged.",
    );
    await expect.element(screen.getByText("Answered", { exact: true })).not.toBeInTheDocument();
  });

  it("isolates questions by coordinator and disables stale mutating actions", async () => {
    const props = { data, onOpenThread: vi.fn(), onCancel: vi.fn(), onAnswer: vi.fn() };
    const screen = await render(
      <ThreadCoordinationPanelContent {...props} threadId={ThreadId.makeUnsafe("another-chat")} />,
    );
    await expect
      .element(screen.getByRole("region", { name: "Thread coordination" }))
      .not.toBeInTheDocument();
    await screen.rerender(<ThreadCoordinationPanelContent {...props} threadId={threadId} stale />);
    await expect.element(screen.getByRole("textbox")).toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Cancel wait", exact: true }))
      .toBeDisabled();
    await expect
      .element(screen.getByRole("button", { name: "Send answer", exact: true }))
      .toBeDisabled();
  });

  it("keeps long task names and a human question inside a compact chat column", async () => {
    const screen = await render(
      <div style={{ width: 360, height: 720 }}>
        <ThreadCoordinationPanelContent
          data={data}
          threadId={threadId}
          onOpenThread={vi.fn()}
          onCancel={vi.fn()}
          onAnswer={vi.fn()}
        />
      </div>,
    );
    await expect.element(screen.getByText("Delegated task needs your answer")).toBeVisible();
    const section = document.querySelector<HTMLElement>('[aria-label="Thread coordination"]')!;
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth + 1);
    const textbox = screen.getByRole("textbox");
    await expect.element(textbox).toHaveAttribute("maxlength", "8000");
    await page.screenshot({
      path: "__screenshots__/ThreadCoordinationPanel.browser.tsx/compact.png",
    });
  });

  it("stops the wait card at the docked side panel's edge", async () => {
    const screen = await render(
      <div className="relative" style={{ width: 1000, height: 480 }}>
        <ThreadCoordinationPanelContent
          data={{ ...data, questions: [] }}
          threadId={threadId}
          onOpenThread={vi.fn()}
          onCancel={vi.fn()}
          onAnswer={vi.fn()}
          contentInsetRightPx={ENVIRONMENT_DOCKED_CONTENT_INSET_PX}
        />
        <SidePanelOverlay open variant="docked" cardClassName="h-80 w-72">
          <div data-testid="side-panel-card" className="h-full" />
        </SidePanelOverlay>
      </div>,
    );
    await expect.element(screen.getByText("1/2 finished")).toBeVisible();
    const card = screen.getByTestId("side-panel-card").element().parentElement!;
    const panelLeft = card.getBoundingClientRect().left;
    const controls = [
      screen.getByText("1/2 finished").element(),
      screen.getByRole("button", { name: "Cancel wait" }).element(),
      ...screen
        .getByRole("button", { name: /^Open thread: / })
        .elements()
        .map((element) => element as HTMLElement),
    ];
    expect(controls).toHaveLength(4);
    for (const control of controls) {
      expect(control.getBoundingClientRect().right).toBeLessThanOrEqual(panelLeft);
    }
    const waitCard = screen.getByText("1/2 finished").element().closest(".rounded-xl")!;
    expect(waitCard.getBoundingClientRect().right).toBeLessThanOrEqual(panelLeft);
  });
});
