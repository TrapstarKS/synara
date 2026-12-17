import "../../index.css";
import {
  SecretRequestId,
  ThreadId,
  EnvironmentId,
  WS_CHANNELS,
  WS_METHODS,
  type SecretRequest,
  type SecretRequestStreamEvent,
  type SealedSecretRequestValue,
  type WsPushMessage,
} from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { cleanup, render } from "vitest-browser-react";
import { generatePairingKeyPair } from "@synara/shared/hostSecrets";
import { openSecretRequestValue } from "@synara/shared/secretRequest";
import { deferred } from "~/lib/pullRequestReactQuery.testUtils";
import type { EnvironmentApi } from "~/lib/peers/environmentApi";
import type { WsTransportState } from "~/wsTransportEvents";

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

afterEach(async () => {
  await cleanup();
  useSecretRequestStore.setState(useSecretRequestStore.getInitialState(), true);
});

describe("SecretRequestCard", () => {
  it("sends the masked value and leaves it in neither the DOM nor the store", async () => {
    seed(pendingRequest());
    const screen = await render(panel());
    const input = screen.getByLabelText("Secret value: API token");
    await expect.element(input).toHaveAttribute("type", "password");
    await expect.element(screen.getByText("Needed to call the staging API")).toBeVisible();
    await expect.element(screen.getByText(/agent can read and copy.+24 hours/)).toBeVisible();
    await input.fill(FAKE_VALUE);
    await userEvent.keyboard("{Enter}");
    expect(fulfill).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Share with agent" }).click();

    expect(fulfill).toHaveBeenCalledExactlyOnceWith({
      id: "secret-1",
      delivery: "file",
      value: FAKE_VALUE,
    });
    await expect.element(input).not.toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(useSecretRequestStore.getState())).not.toContain(FAKE_VALUE);
    expect(JSON.stringify(localStorage)).not.toContain(FAKE_VALUE);
  });

  it("shows only the approved check and sends an explicit one-time response", async () => {
    const request = pendingRequest({ target: "anthropic" });
    seed(request);
    const screen = await render(<div style={{ width: 260 }}>{panel()}</div>);
    await expect.element(screen.getByText("Check Anthropic access")).toBeVisible();
    await expect.element(screen.getByText("https://api.anthropic.com/v1/models")).toBeVisible();
    await expect.element(screen.getByText(/agent sees only the HTTP status/)).toBeVisible();
    await expect.element(screen.getByRole("link")).not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Share with agent" }))
      .not.toBeInTheDocument();
    expect(screen.container.innerHTML).not.toContain(request.reason);
    expect(screen.container.innerHTML).not.toContain(request.label);
    const card = screen.getByRole("form").element();
    expect(card.scrollWidth).toBeLessThanOrEqual(card.clientWidth);
    const input = screen.getByLabelText("Secret value: Anthropic");
    await input.fill(FAKE_VALUE);
    await userEvent.keyboard("{Enter}");
    expect(fulfill).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Check once" }).click();
    expect(fulfill).toHaveBeenCalledExactlyOnceWith({
      id: request.id,
      delivery: "secretRef",
      value: FAKE_VALUE,
    });
    await expect.element(input).not.toBeInTheDocument();
    expect(screen.container.innerHTML).not.toContain(FAKE_VALUE);
  });

  it("drops drafts on delivery and API destination changes even if the ID stays the same", async () => {
    const request = pendingRequest();
    seed(request);
    const screen = await render(panel());
    const input = screen.getByLabelText("Secret value: API token");
    await input.fill(FAKE_VALUE);
    const oldInput = input.element() as HTMLInputElement;
    seed({ ...request, target: "openai" });
    const key = screen.getByLabelText("Secret value: OpenAI");
    await expect.element(key).toHaveValue("");
    expect(oldInput.value).toBe("");
    await key.fill(FAKE_VALUE);
    seed({ ...request, target: "github" });
    await expect.element(screen.getByLabelText("Secret value: GitHub")).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Check once" })).toBeDisabled();
    expect(fulfill).not.toHaveBeenCalled();
  });

  it("ignores a late response after a request is replaced", async () => {
    const reply = deferred<void>();
    fulfill.mockReturnValueOnce(reply.promise);
    const request = pendingRequest();
    seed(request);
    const screen = await render(panel());
    const input = screen.getByLabelText("Secret value: API token");
    await input.fill(FAKE_VALUE);
    await screen.getByRole("button", { name: "Share with agent" }).click();
    await expect.element(input).toHaveValue("");
    await expect.element(input).toBeDisabled();
    seed({ ...request, target: "openai" });
    const next = screen.getByLabelText("Secret value: OpenAI");
    await next.fill("new fixture");
    reply.resolve();
    await expect.element(next).toHaveValue("new fixture");
    expect(fulfill).toHaveBeenCalledOnce();
  });

  it("rejects a multiline paste without retaining the previous value", async () => {
    seed(pendingRequest());
    const screen = await render(panel());
    const input = screen.getByLabelText("Secret value: API token");
    await input.fill(FAKE_VALUE);
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "test\nfixture");
    const paste = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    input.element().dispatchEvent(paste);
    expect(paste.defaultPrevented).toBe(true);
    await expect.element(input).toHaveValue("");
    await expect.element(screen.getByRole("button", { name: "Share with agent" })).toBeDisabled();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("single line");
  });

  it.each(["constructor", "__proto__", "https://untrusted.example"])(
    "never falls back to sharing a file for %s",
    async (target) => {
      seed(pendingRequest({ target: target as SecretRequest["target"] }));
      const screen = await render(panel());
      await expect.element(screen.getByRole("form")).not.toBeInTheDocument();
      expect(fulfill).not.toHaveBeenCalled();
    },
  );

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
    fulfill.mockRejectedValue(new Error(FAKE_VALUE));
    seed(pendingRequest());
    const screen = await render(panel());
    await screen.getByLabelText("Secret value: API token").fill(FAKE_VALUE);
    await screen.getByRole("button", { name: "Share with agent" }).click();
    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent("Could not send the secret. Try again.");
    await expect.element(screen.getByLabelText("Secret value: API token")).toBeEnabled();
    await expect.element(screen.getByLabelText("Secret value: API token")).toHaveValue("");
    expect(document.body.textContent).not.toContain(FAKE_VALUE);
  });
});

function remotePanel() {
  const request = vi.fn(async (_method: string, _payload: unknown) => {});
  let listener: (message: WsPushMessage<typeof WS_CHANNELS.secretRequestEvent>) => void;
  let stateListener: (state: WsTransportState) => void;
  const unsubscribe = vi.fn();
  const removeState = vi.fn();
  const peer: EnvironmentApi = {
    kind: "peer",
    environmentId: EnvironmentId.makeUnsafe("mac"),
    readNativeApi: () => undefined,
    request: request as EnvironmentApi["request"],
    subscribe: ((channel: string, callback: typeof listener) => {
      expect(channel).toBe(WS_CHANNELS.secretRequestEvent);
      listener = callback;
      return unsubscribe;
    }) as EnvironmentApi["subscribe"],
    onStateChange: (callback) => {
      stateListener = callback;
      return removeState;
    },
  };
  return {
    ui: (
      <ComposerAsyncUserInputPanel
        threadId={threadId}
        peer={peer}
        computerName="Mac"
        messages={[]}
        onRespond={vi.fn()}
      />
    ),
    push: (data: SecretRequestStreamEvent) =>
      listener({ type: "push", channel: WS_CHANNELS.secretRequestEvent, sequence: 1, data }),
    disconnect: () => stateListener("closed"),
    request,
    unsubscribe,
    removeState,
  };
}

it("seals a peer response for its host and keeps a colliding local request separate", async () => {
  seed(pendingRequest({ label: "Local only" }));
  const pair = await generatePairingKeyPair();
  const request = pendingRequest({ recipientPublicJwk: pair.publicJwk });
  const remote = remotePanel();
  const screen = await render(remote.ui);
  remote.push({ type: "snapshot", requests: [request] });
  await expect.element(screen.getByText("Mac")).toBeVisible();
  expect(screen.getByText("Local only").query()).toBeNull();
  const input = screen.getByLabelText("Secret value: API token");
  await input.fill(FAKE_VALUE);
  await screen.getByRole("button", { name: "Share with agent" }).click();
  await expect.element(input).not.toBeInTheDocument();
  expect(remote.request).toHaveBeenCalledTimes(1);
  const [method, payload] = remote.request.mock.calls[0]!;
  expect(method).toBe(WS_METHODS.secretRequestFulfill);
  expect(payload).toMatchObject({ id: request.id, delivery: "file" });
  expect(JSON.stringify(payload)).not.toContain(FAKE_VALUE);
  const sealed = (payload as { value: SealedSecretRequestValue }).value;
  expect(await openSecretRequestValue(request, sealed, pair.privateKey)).toBe(FAKE_VALUE);
  expect(fulfill).not.toHaveBeenCalled();
  await screen.rerender(panel());
  await expect.element(screen.getByText("Local only")).toBeVisible();
  expect(remote.unsubscribe).toHaveBeenCalledTimes(1);
  expect(remote.removeState).toHaveBeenCalledTimes(1);
});

it("seals the check for the displayed computer and endpoint", async () => {
  const pair = await generatePairingKeyPair();
  const request = pendingRequest({ recipientPublicJwk: pair.publicJwk, target: "github" });
  const remote = remotePanel();
  const screen = await render(remote.ui);
  remote.push({ type: "snapshot", requests: [request] });
  await expect.element(screen.getByText("Mac")).toBeVisible();
  await expect.element(screen.getByText("Encrypted in transit")).toBeVisible();
  await expect.element(screen.getByText("https://api.github.com/user")).toBeVisible();
  const input = screen.getByLabelText("Secret value: GitHub");
  await input.fill(FAKE_VALUE);
  await screen.getByRole("button", { name: "Check once" }).click();
  await expect.element(input).not.toBeInTheDocument();
  expect(remote.request).toHaveBeenCalledExactlyOnceWith(WS_METHODS.secretRequestFulfill, {
    id: request.id,
    delivery: "secretRef",
    value: expect.any(Object),
  });
  const payload = remote.request.mock.calls[0]![1] as { value: SealedSecretRequestValue };
  expect(JSON.stringify(payload)).not.toContain(FAKE_VALUE);
  expect(await openSecretRequestValue(request, payload.value, pair.privateKey)).toBe(FAKE_VALUE);
  await expect(
    openSecretRequestValue({ ...request, target: "openai" }, payload.value, pair.privateKey),
  ).rejects.toThrow();
  expect(fulfill).not.toHaveBeenCalled();
});

it("drops remote drafts on disconnect, waits for a fresh snapshot and cancels on the peer", async () => {
  const remote = remotePanel();
  const screen = await render(remote.ui);
  const pair = await generatePairingKeyPair();
  const request = pendingRequest({ recipientPublicJwk: pair.publicJwk });
  const snapshot = { type: "snapshot", requests: [request] } as const;
  remote.push(snapshot);
  const input = screen.getByLabelText("Secret value: API token");
  await input.fill(FAKE_VALUE);
  remote.disconnect();
  await expect.element(input).not.toBeInTheDocument();
  remote.push({ type: "secretRequest.updated", request });
  await expect.element(input).not.toBeInTheDocument();
  remote.push(snapshot);
  await expect.element(input).toHaveValue("");
  await screen.getByRole("button", { name: "Cancel" }).click();
  expect(remote.request).toHaveBeenCalledExactlyOnceWith(WS_METHODS.secretRequestCancel, {
    id: request.id,
    threadId,
  });
  expect(cancel).not.toHaveBeenCalled();
});

it("never falls back to a plaintext input when a peer lacks a key", async () => {
  const remote = remotePanel();
  const screen = await render(remote.ui);
  remote.push({ type: "snapshot", requests: [pendingRequest()] });
  await expect.element(screen.getByText(/Open this conversation/)).toBeVisible();
  expect(screen.getByLabelText("Secret value: API token").query()).toBeNull();
  expect(remote.request).not.toHaveBeenCalled();
});

it("masks again on blur and rejects an oversized UTF-8 value without truncation", async () => {
  seed(pendingRequest());
  const screen = await render(panel());
  const input = screen.getByLabelText("Secret value: API token");
  const oversized = "é".repeat(4097);
  await input.fill(oversized);
  await expect.element(input).toHaveValue(oversized);
  await expect.element(screen.getByRole("button", { name: "Share with agent" })).toBeDisabled();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("8 KiB");
  await input.fill(FAKE_VALUE);
  await screen.getByRole("button", { name: "Show secret" }).click();
  await expect.element(input).toHaveAttribute("type", "text");
  window.dispatchEvent(new Event("blur"));
  await expect.element(input).toHaveAttribute("type", "password");
  expect(fulfill).not.toHaveBeenCalled();
});
