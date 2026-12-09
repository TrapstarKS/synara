import "../../index.css";

import type { DesktopBridge } from "@synara/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const FAKE_SECRET = "fake-secret-for-tests-only-0123456789";
const OTHER_SECRET = "fake-rotated-secret-for-tests-9876543210";

const harness = vi.hoisted(() => ({
  url: "https://bots.example/org/0f8fad5b-d9cb-469f-a165-70867728950e",
  endpoint: "https://hub.example/mcp/hosts/computer",
  setIdentity: vi.fn(),
  rotate: vi.fn(),
  disable: vi.fn(),
}));

vi.mock("~/appSettings", () => ({
  useAppSettings: () => ({ settings: { hostedWorkspaceUrl: harness.url } }),
}));
vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    server: {
      setExternalMcpCallerIdentity: harness.setIdentity,
      rotateExternalMcpCallerSecret: harness.rotate,
      disableExternalMcpCallerIdentity: harness.disable,
    },
  }),
}));

import { HostedBotsCallerIdentity, callerIdentityAudience } from "./HostedBotsCallerIdentity";

const previousBridge = window.desktopBridge;
const getState = vi.fn();
let mounted: Awaited<ReturnType<typeof render>> | null = null;

const connectedState = () => ({
  status: "connected" as const,
  origin: "https://bots.example",
  endpoint: harness.endpoint,
  integrationId: "mcp_int_test",
  expiresAt: "2099-01-01T00:00:00Z",
});

describe("HostedBotsCallerIdentity", () => {
  beforeEach(() => {
    harness.url = "https://bots.example/org/0f8fad5b-d9cb-469f-a165-70867728950e";
    harness.endpoint = "https://hub.example/mcp/hosts/computer";
    getState.mockReset().mockImplementation(async () => connectedState());
    harness.setIdentity.mockReset().mockImplementation(async (input: { secret?: string }) => ({
      config: { required: true, issuer: "x", audience: "hub.example", org: "o" },
      ...(input.secret ? {} : { generatedSecret: FAKE_SECRET }),
    }));
    harness.rotate.mockReset().mockResolvedValue({ generatedSecret: OTHER_SECRET });
    harness.disable.mockReset().mockResolvedValue({ disabled: true });
    window.desktopBridge = {
      hostedWorkspace: { synaraConnection: { getState } },
    } as unknown as DesktopBridge;
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    if (previousBridge) window.desktopBridge = previousBridge;
    else delete window.desktopBridge;
    vi.restoreAllMocks();
  });

  it("derives the audience from the hub endpoint", () => {
    expect(callerIdentityAudience("https://Hub.Example/mcp/hosts/a")).toEqual({
      audience: "hub.example",
      signable: true,
    });
    expect(callerIdentityAudience("https://hub.example:8443/mcp/hosts/a").signable).toBe(false);
    expect(callerIdentityAudience("http://hub.example/mcp/hosts/a").signable).toBe(false);
    expect(callerIdentityAudience(null).audience).toBeNull();
  });

  it("shows a generated secret once and not again after reopening", async () => {
    mounted = await render(<HostedBotsCallerIdentity />);
    await expect.element(page.getByText("hub.example", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Turn on identity" }).click();
    expect(harness.setIdentity).toHaveBeenCalledExactlyOnceWith({
      integrationId: "mcp_int_test",
      required: true,
      issuer: "https://bots.example",
      audience: "hub.example",
      org: "0f8fad5b-d9cb-469f-a165-70867728950e",
    });
    await expect
      .element(page.getByText(`MCP_CALLER_IDENTITY=hub.example=${FAKE_SECRET}`))
      .toBeVisible();

    await mounted.unmount();
    mounted = await render(<HostedBotsCallerIdentity />);
    await expect.element(page.getByText("hub.example", { exact: true })).toBeVisible();
    expect(document.body.textContent).not.toContain(FAKE_SECRET);
  });

  it("rotation replaces the shown secret with the new one", async () => {
    mounted = await render(<HostedBotsCallerIdentity />);
    await page.getByRole("button", { name: "Turn on identity" }).click();
    await expect.element(page.getByText(new RegExp(FAKE_SECRET))).toBeVisible();
    await page.getByRole("button", { name: "Rotate secret" }).click();
    expect(harness.rotate).toHaveBeenCalledExactlyOnceWith({ integrationId: "mcp_int_test" });
    await expect.element(page.getByText(new RegExp(OTHER_SECRET))).toBeVisible();
    expect(document.body.textContent).not.toContain(FAKE_SECRET);
    await page.getByRole("button", { name: "Hide secret" }).click();
    expect(document.body.textContent).not.toContain(OTHER_SECRET);
  });

  it("uses a pasted secret without echoing it and clears the field", async () => {
    mounted = await render(<HostedBotsCallerIdentity />);
    const field = page.getByLabelText("Use an existing secret (optional)");
    await field.fill(FAKE_SECRET);
    await page.getByRole("button", { name: "Turn on identity" }).click();
    expect(harness.setIdentity.mock.calls[0]?.[0]).toMatchObject({ secret: FAKE_SECRET });
    await expect.element(page.getByText("Bot identity is on.")).toBeVisible();
    await expect.element(field).toHaveValue("");
    expect(document.body.textContent).not.toContain(FAKE_SECRET);
  });

  it("refuses the required identity when the hub endpoint is not https on the default port", async () => {
    harness.endpoint = "http://hub.example:3773/mcp/hosts/computer";
    mounted = await render(<HostedBotsCallerIdentity />);
    await expect.element(page.getByRole("alert")).toHaveTextContent(/must use https/);
    await expect.element(page.getByRole("button", { name: "Turn on identity" })).toBeDisabled();
  });

  it("asks before turning the identity off", async () => {
    mounted = await render(<HostedBotsCallerIdentity />);
    await page.getByRole("button", { name: "Turn off identity" }).click();
    await expect.element(page.getByText("Turn off bot identity?")).toBeVisible();
    expect(harness.disable).not.toHaveBeenCalled();
    await page.getByRole("alertdialog").getByRole("button", { name: "Turn off identity" }).click();
    expect(harness.disable).toHaveBeenCalledExactlyOnceWith({ integrationId: "mcp_int_test" });
    await expect.element(page.getByText("Bot identity is off.")).toBeVisible();
  });

  it("asks for the Synara connection first", async () => {
    getState.mockReset().mockResolvedValue({
      status: "disconnected",
      origin: null,
      endpoint: null,
      integrationId: null,
      expiresAt: null,
    });
    mounted = await render(<HostedBotsCallerIdentity />);
    await expect
      .element(page.getByText("Connect Synara above to set up bot identity."))
      .toBeVisible();
  });
});
