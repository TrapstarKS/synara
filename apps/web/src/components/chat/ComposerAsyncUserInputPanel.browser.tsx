import "../../index.css";
import { MessageId, SecretRequestId, ThreadId } from "@synara/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { useSecretRequestStore } from "~/secretRequestStore";
import type { ChatMessage } from "../../types";
import { asyncQuestionDraftKey, useAsyncUserInputDraftStore } from "./asyncUserInputDraftStore";
import { AsyncUserInputCard } from "./AsyncUserInputCard";
import { ComposerAsyncUserInputPanel } from "./ComposerAsyncUserInputPanel";

const threadId = ThreadId.makeUnsafe("chat-panel");
const question: ChatMessage = {
  id: MessageId.makeUnsafe("composer-question"),
  role: "assistant",
  text: "More context?",
  createdAt: "2026-09-19T00:00:00.000Z",
  streaming: false,
  source: "native",
  asyncUserInput: { questions: [{ title: "Which project?" }] },
};

describe("ComposerAsyncUserInputPanel", () => {
  afterEach(() => {
    useAsyncUserInputDraftStore.setState(useAsyncUserInputDraftStore.getInitialState(), true);
    useSecretRequestStore.setState(useSecretRequestStore.getInitialState(), true);
  });

  it("ignores only pending questions in a collapsed narrow panel and leaves secret requests alone", async () => {
    const other = {
      ...question,
      id: MessageId.makeUnsafe("other"),
      asyncUserInput: { questions: [{ title: "When?" }, { title: "Why?" }] },
    };
    const answered = {
      ...question,
      id: MessageId.makeUnsafe("answered"),
      asyncUserInput: {
        ...question.asyncUserInput!,
        response: { messageId: MessageId.makeUnsafe("answer"), answers: ["Synara"] },
      },
    };
    const ignored = {
      ...question,
      id: MessageId.makeUnsafe("ignored"),
      asyncUserInput: { ...question.asyncUserInput!, dismissed: true },
    };
    useSecretRequestStore.getState().applyEvent({
      type: "snapshot",
      requests: [
        {
          id: SecretRequestId.makeUnsafe("secret"),
          threadId,
          label: "API token",
          reason: "Needed for testing",
          expiresAt: new Date(Date.now() + 600_000).toISOString(),
          status: "pending",
        },
      ],
    });
    const onRespond = vi.fn();
    const onDismiss = vi.fn().mockResolvedValue(undefined);
    const view = (messages: ChatMessage[]) => (
      <div style={{ width: 280 }}>
        <ComposerAsyncUserInputPanel
          threadId={threadId}
          messages={messages}
          onRespond={onRespond}
          onDismiss={onDismiss}
        />
      </div>
    );
    const screen = await render(view([question, answered, ignored, other]));
    const trigger = screen.getByRole("button", { name: "3 questions await your answer" });
    const ignore = screen.getByRole("button", { name: "Ignore all" });
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    expect(trigger.element().getBoundingClientRect().right).toBeLessThanOrEqual(
      ignore.element().getBoundingClientRect().left,
    );
    await ignore.click();
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith([question.id, other.id]);
    expect(onRespond).not.toHaveBeenCalled();
    await expect.element(trigger).toHaveAttribute("aria-expanded", "false");
    await screen.rerender(view([answered, ignored]));
    await expect.element(ignore).not.toBeInTheDocument();
    await expect.element(screen.getByLabelText("Secret value: API token")).toBeVisible();
  });

  it("ignores a collapsed card and protects its transcript draft until a failed request can be retried", async () => {
    let reject!: (cause: Error) => void;
    const onDismiss = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<void>((_, fail) => {
            reject = fail;
          }),
      )
      .mockResolvedValue(undefined);
    const onRespond = vi.fn();
    const other = {
      ...question,
      id: MessageId.makeUnsafe("other"),
      asyncUserInput: { questions: [{ title: "When?" }, { title: "Why?" }] },
    };
    const screen = await render(
      <>
        <ComposerAsyncUserInputPanel
          threadId={threadId}
          messages={[other, question]}
          onRespond={onRespond}
          onDismiss={onDismiss}
        />
        <AsyncUserInputCard
          defaultOpen
          messageId={question.id}
          draftKey={asyncQuestionDraftKey(threadId, question.id)}
          input={question.asyncUserInput!}
          onRespond={onRespond}
        />
      </>,
    );
    await screen.getByRole("textbox").fill("Draft");
    await screen.getByRole("button", { name: "3 questions await your answer" }).click();
    const ignore = screen.getByRole("button", { name: "Ignore question", exact: true });
    await ignore.click();
    expect(onDismiss).toHaveBeenCalledExactlyOnceWith([question.id]);
    await expect
      .element(screen.getByRole("button", { name: "1 question", exact: true }).nth(0))
      .toHaveAttribute("aria-expanded", "false");
    await expect.element(ignore).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Ignore all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Send answer" })).toBeDisabled();
    reject(new Error("Connection interrupted"));
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Connection interrupted");
    await expect.element(screen.getByRole("textbox")).toHaveValue("Draft");
    await expect.element(screen.getByRole("button", { name: "Send answer" })).toBeEnabled();
    await ignore.click();
    expect(onDismiss).toHaveBeenCalledTimes(2);
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    expect(onRespond).not.toHaveBeenCalled();
  });

  it("prevents ignoring a question while its answer is being submitted", async () => {
    let accept!: () => void;
    const onRespond = () =>
      new Promise<void>((resolve) => {
        accept = resolve;
      });
    const screen = await render(
      <ComposerAsyncUserInputPanel
        threadId={threadId}
        messages={[question]}
        onRespond={onRespond}
        onDismiss={vi.fn()}
      />,
    );
    await screen.getByRole("button", { name: "1 question awaits your answer" }).click();
    await screen.getByRole("textbox").fill("Synara");
    await screen.getByRole("button", { name: "Send answer" }).click();
    await expect.element(screen.getByRole("button", { name: "Ignore all" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Ignore question" })).toBeDisabled();
    accept();
    await expect.element(screen.getByText("Answered", { exact: true })).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Ignore all" })).toBeDisabled();
  });

  it("keeps questions accessible as new output arrives and preserves the ordinary composer", async () => {
    const onRespond = vi.fn().mockResolvedValue(undefined);
    const view = (messages: ChatMessage[]) => (
      <>
        <ComposerAsyncUserInputPanel
          threadId="chat-panel"
          messages={messages}
          onRespond={onRespond}
        />
        <textarea aria-label="Conversation composer" />
      </>
    );
    const screen = await render(view([question]));
    await screen.getByRole("textbox", { name: "Conversation composer" }).fill("Keep working");
    const later: ChatMessage = {
      id: MessageId.makeUnsafe("later-output"),
      role: "assistant",
      createdAt: question.createdAt,
      text: "Working on the next file",
      streaming: true,
    };
    await screen.rerender(view([question, later]));
    await screen.getByRole("button", { name: "1 question awaits your answer" }).click();
    await screen.getByRole("textbox", { name: "Answer: Which project?" }).fill("Synara");
    await screen.getByRole("button", { name: "Send answer" }).click();
    expect(onRespond).toHaveBeenCalledExactlyOnceWith(question.id, ["Synara"]);
    await expect
      .element(screen.getByRole("textbox", { name: "Conversation composer" }))
      .toHaveValue("Keep working");
    await screen.rerender(
      view([
        {
          ...question,
          asyncUserInput: {
            ...question.asyncUserInput!,
            response: { messageId: MessageId.makeUnsafe("answer"), answers: ["Synara"] },
          },
        },
        { ...later, streaming: false },
      ]),
    );
    await expect
      .element(screen.getByRole("button", { name: "1 question awaits your answer" }))
      .not.toBeInTheDocument();
  });
});
