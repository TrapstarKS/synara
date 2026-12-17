import "../../index.css";

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";

import { deferred } from "~/lib/pullRequestReactQuery.testUtils";
import { WorkLogSecretRequestCard } from "./WorkLogSecretRequestCard";

const harness = vi.hoisted(() => ({
  answer: vi.fn(async () => {}),
  openExternal: vi.fn(async () => {}),
  context: vi.fn(),
}));
vi.mock("~/nativeApi", () => {
  const api = () => ({
    secretRequest: { answer: harness.answer },
    shell: { openExternal: harness.openExternal },
  });
  return { ensureNativeApi: api, readNativeApi: api };
});
vi.mock("~/lib/hosts/executionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("~/lib/hosts/executionContext")>()),
  readExecutionContext: harness.context,
}));

const request = {
  requestId: "secret:fixture",
  label: "Untrusted label",
  reason: "Untrusted reason",
  placeholder: "Untrusted placeholder",
  url: "https://github.com/org/project/issues/42",
};
const token = "github_pat_fixtureSecret";
const field = page.getByLabelText("GitHub personal access token");
const read = page.getByRole("button", { name: "Read issue" });
const decline = page.getByRole("button", { name: "Decline" });

beforeEach(() => {
  harness.answer.mockReset();
  harness.openExternal.mockReset();
  const local = { environmentId: "local" };
  harness.context
    .mockReset()
    .mockReturnValue({ remote: null, controller: local, execution: local });
});
afterEach(cleanup);

it("shows the verified issue and only submits on an explicit read", async () => {
  const screen = await render(
    <WorkLogSecretRequestCard request={request} threadId="thread-fixture" />,
  );
  expect(screen.container.innerHTML).not.toContain("Untrusted");
  await expect.element(page.getByText(/api.github.com/)).toBeVisible();
  await page.getByRole("button", { name: "Open org/project #42 on GitHub" }).click();
  expect(harness.openExternal).toHaveBeenCalledExactlyOnceWith(request.url);
  await expect.element(field).toHaveAttribute("type", "password");
  await expect.element(field).toHaveAttribute("autocomplete", "new-password");
  await field.fill("   ");
  await expect.element(read).toBeDisabled();
  await field.fill(token);
  await userEvent.keyboard("{Enter}");
  expect(screen.container.innerHTML).not.toContain(token);
  expect(harness.answer).not.toHaveBeenCalled();

  await read.click();
  await expect.element(field).not.toBeInTheDocument();
  expect(harness.answer).toHaveBeenCalledExactlyOnceWith({
    threadId: "thread-fixture",
    requestId: request.requestId,
    answer: { type: "save", secret: token },
  });
});

it("remasks on blur and declines without sending the token", async () => {
  await render(<WorkLogSecretRequestCard request={request} threadId="thread-fixture" />);
  await field.fill(token);
  await page.getByRole("button", { name: "Show token" }).click();
  await expect.element(field).toHaveAttribute("type", "text");
  await field.fill("");
  await expect.element(field).toHaveAttribute("type", "password");
  await field.fill(token);
  await page.getByRole("button", { name: "Show token" }).click();
  (decline.element() as HTMLButtonElement).focus();
  await expect.element(field).toHaveAttribute("type", "password");
  await decline.click();
  await expect.element(field).not.toBeInTheDocument();
  expect(harness.answer).toHaveBeenCalledExactlyOnceWith({
    threadId: "thread-fixture",
    requestId: request.requestId,
    answer: { type: "decline" },
  });
});

it("clears a pending value immediately, suppresses raw errors and permits a fresh attempt", async () => {
  const pending = deferred<void>();
  harness.answer.mockReturnValueOnce(pending.promise);
  const screen = await render(
    <WorkLogSecretRequestCard request={request} threadId="thread-fixture" />,
  );
  await field.fill("unrelated-password");
  await read.click();
  await expect.element(page.getByRole("alert")).toHaveTextContent("GitHub personal access token");
  expect(harness.answer).not.toHaveBeenCalled();
  await field.fill(token);
  await page.getByRole("button", { name: "Show token" }).click();
  await read.click();
  await expect.element(field).toHaveValue("");
  await expect.element(field).toHaveAttribute("type", "password");
  await expect.element(decline).toBeDisabled();
  await expect.element(read).toBeDisabled();
  pending.reject(new Error(`RPC error: ${token}`));
  await expect.element(page.getByRole("alert")).toHaveTextContent("Couldn’t confirm");
  expect(screen.container.innerHTML).not.toContain(token);
  await expect.element(read).toBeDisabled();
  await field.fill("ghp_retry");
  await read.click();
  await expect.element(field).not.toBeInTheDocument();
});

it("ignores late replies and drops the secret on identity changes and expiry", async () => {
  const pending = deferred<void>();
  harness.answer.mockReturnValueOnce(pending.promise);
  const screen = await render(<WorkLogSecretRequestCard request={request} threadId="thread-A" />);
  await field.fill(token);
  await read.click();
  await screen.rerender(<WorkLogSecretRequestCard request={request} threadId="thread-B" />);
  await field.fill("ghp_new");
  pending.resolve();
  await expect.element(field).toHaveValue("ghp_new");
  const next = { ...request, requestId: "secret:next" };
  await screen.rerender(<WorkLogSecretRequestCard request={next} threadId="thread-B" />);
  await expect.element(field).toHaveValue("");
  await field.fill(token);
  const oldInput = field.element() as HTMLInputElement;
  await screen.rerender(
    <WorkLogSecretRequestCard request={{ ...next, status: "timed_out" }} threadId="thread-B" />,
  );
  expect(oldInput.value).toBe("");
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(page.getByRole("status")).toHaveTextContent("expired");
  expect(harness.answer).toHaveBeenCalledOnce();
});

it("closes when the server has stopped waiting", async () => {
  harness.answer.mockRejectedValueOnce(new Error("This secret request is no longer waiting."));
  await render(<WorkLogSecretRequestCard request={request} threadId="thread-fixture" />);
  await field.fill(token);
  await read.click();
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(page.getByRole("status")).toHaveTextContent("closed");
});

it.each([
  "javascript:alert(1)",
  "https://github.com.example/org/project/issues/42",
  request.url + "?next=other",
  "https://github.com/org/project/pull/42",
  "",
])("refuses an invalid destination %s", async (url) => {
  await render(
    <WorkLogSecretRequestCard request={{ ...request, url }} threadId="thread-fixture" />,
  );
  await expect.element(field).not.toBeInTheDocument();
  await expect.element(page.getByRole("button")).not.toBeInTheDocument();
});

it("never requests input for a remote or unknown host", async () => {
  harness.context.mockReturnValue({ remote: { environmentId: "remote" } });
  const screen = await render(
    <WorkLogSecretRequestCard request={request} threadId="thread-fixture" />,
  );
  await expect.element(field).not.toBeInTheDocument();
  harness.context.mockReturnValue(undefined);
  await screen.rerender(<WorkLogSecretRequestCard request={request} threadId="thread-fixture" />);
  await expect.element(field).not.toBeInTheDocument();
  expect(harness.answer).not.toHaveBeenCalled();
});

it("wraps long repository names on narrow screens", async () => {
  const url = `https://github.com/owner/${"r".repeat(100)}/issues/42`;
  const screen = await render(
    <div style={{ width: 260 }}>
      <WorkLogSecretRequestCard request={{ ...request, url }} threadId="thread-fixture" />
    </div>,
  );
  const card = screen.container.querySelector("section")!;
  expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
});
