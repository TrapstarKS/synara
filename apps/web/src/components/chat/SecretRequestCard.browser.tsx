import "../../index.css";
import { SecretRequestId, ThreadId, type SecretRequest } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

const fulfill = vi.fn();
const cancel = vi.fn();
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ secretRequest: { fulfill, cancel } }),
}));

import { useSecretRequestStore } from "~/secretRequestStore";
import { ComposerAsyncUserInputPanel } from "./ComposerAsyncUserInputPanel";

// A fake value: never a real secret, even in tests.
const FAKE_VALUE = "fake-secret-value-123";
const threadId = ThreadId.makeUnsafe("secret-thread");

function pendingRequest(overrides: Partial<SecretRequest> = {}): SecretRequest {
  return {
    id: SecretRequestId.makeUnsafe("secret-1"),
    threadId,
    label: "API token",
    reason: "Needed to call the staging API",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    status: "pending",
    ...overrides,
  };
}

function seed(...requests: SecretRequest[]) {
  useSecretRequestStore.getState().applyEvent({ type: "snapshot", requests });
}

const panel = () => (
  <ComposerAsyncUserInputPanel threadId={threadId} messages={[]} onRespond={vi.fn()} />
);

beforeEach(() => {
  fulfill.mockReset().mockResolvedValue(undefined);
  cancel.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  useSecretRequestStore.setState(useSecretRequestStore.getInitialState(), true);
});

describe("SecretRequestCard", () => {
  it("sends the masked value and leaves it in neither the DOM nor the store", async () => {
    seed(pendingRequest());
    const screen = await render(panel());
    const input = screen.getByLabelText("Secret value: API token");
    await expect.element(input).toHaveAttribute("type", "password");
    await expect.element(screen.getByText("Needed to call the staging API")).toBeVisible();
    await input.fill(FAKE_VALUE);
    await screen.getByRole("button", { name: "Send" }).click();

    expect(fulfill).toHaveBeenCalledExactlyOnceWith({
      id: "secret-1",
      value: FAKE_VALUE,
    });
    await expect.element(input).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(useSecretRequestStore.getState())).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(localStorage)).not.toContain(FAKE_VALUE);
  });

  it("cancels the request", async () => {
    seed(pendingRequest());
    const screen = await render(panel());
    await screen.getByRole("button", { name: "Cancel" }).click();
    expect(cancel).toHaveBeenCalledExactlyOnceWith({ id: "secret-1" });
    expect(fulfill).not.toHaveBeenCalled();
    await expect.element(screen.getByLabelText("Secret value: API token")).not.toBeInTheDocument();
  });

  it("disappears at expiry and when the server reports it finished", async () => {
    seed(
      pendingRequest({ expiresAt: new Date(Date.now() + 200).toISOString() }),
      pendingRequest({ id: SecretRequestId.makeUnsafe("secret-2"), label: "Password" }),
      pendingRequest({
        id: SecretRequestId.makeUnsafe("other-thread"),
        threadId: ThreadId.makeUnsafe("another-thread"),
        label: "Elsewhere",
      }),
    );
    const screen = await render(panel());
    await expect.element(screen.getByLabelText("Secret value: Password")).toBeVisible();
    expect(screen.getByLabelText("Secret value: Elsewhere").query()).toBeNull();
    await expect.element(screen.getByLabelText("Secret value: API token")).not.toBeInTheDocument();

    useSecretRequestStore.getState().applyEvent({
      type: "secretRequest.updated",
      request: pendingRequest({
        id: SecretRequestId.makeUnsafe("secret-2"),
        label: "Password",
        status: "expired",
      }),
    });
    await expect.element(screen.getByLabelText("Secret value: Password")).not.toBeInTheDocument();
  });

  it("keeps the card and shows an error when sending fails", async () => {
    fulfill.mockRejectedValue(new Error("boom"));
    seed(pendingRequest());
    const screen = await render(panel());
    await screen.getByLabelText("Secret value: API token").fill(FAKE_VALUE);
    await screen.getByRole("button", { name: "Send" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Could not send the secret. Try again.");
    await expect.element(screen.getByLabelText("Secret value: API token")).toBeEnabled();
  });
});
