import "../../index.css";
import type {
  HostedBotsChannel,
  HostedBotsConversationPage,
  HostedBotsMessage,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({ readHostedBots: vi.fn() }));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({ server: { readHostedBots: harness.readHostedBots } }),
}));

import { HostedBotsConversation } from "./HostedBotsConversation";

const channels: HostedBotsChannel[] = [
  { id: "general", name: "general", member: true, url: null },
  { id: "ops", name: "ops", member: true, url: null },
  { id: "secret", name: "secret", member: false, url: null },
];

const message = (id: string, text: string, authorName = "Ana"): HostedBotsMessage => ({
  id,
  authorName,
  authorKind: "agent",
  text,
  createdAt: null,
  untrusted: true,
});

const conversationPage = (
  conversationId: string,
  messages: HostedBotsMessage[],
  nextBefore: string | null,
): { view: "conversation"; data: HostedBotsConversationPage } => ({
  view: "conversation",
  data: { untrusted: true, conversationId, messages, nextBefore },
});

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsConversation connectorId="bots" agentName="Ana" channels={channels} />
    </QueryClientProvider>,
  );
}

function renderedMessageIds(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-message-id]")].map(
    (node) => node.dataset.messageId!,
  );
}

describe("HostedBotsConversation", () => {
  beforeEach(() => {
    harness.readHostedBots.mockReset();
    harness.readHostedBots.mockImplementation(
      async (input: { conversationId: string; before?: string }) => {
        if (input.conversationId === "ops") {
          return conversationPage("ops", [message("o1", "ops message")], null);
        }
        if (input.before === "m3") {
          return conversationPage(
            "general",
            [message("m1", "first"), message("m2", "second")],
            null,
          );
        }
        return conversationPage("general", [message("m3", "third"), message("m4", "fourth")], "m3");
      },
    );
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("paginação before: loads earlier pages with the oldest page's cursor", async () => {
    await mount();
    await expect.element(page.getByText("fourth")).toBeVisible();
    expect(harness.readHostedBots).toHaveBeenCalledWith({
      view: "conversation",
      connectorId: "bots",
      conversationId: "general",
    });
    expect(renderedMessageIds()).toEqual(["m3", "m4"]);

    await page.getByRole("button", { name: "Load earlier" }).click();
    await expect.element(page.getByText("first")).toBeVisible();
    expect(harness.readHostedBots).toHaveBeenCalledWith({
      view: "conversation",
      connectorId: "bots",
      conversationId: "general",
      before: "m3",
    });
    // Older page goes above, in order; the last page has no cursor, so the button goes away.
    expect(renderedMessageIds()).toEqual(["m1", "m2", "m3", "m4"]);
    expect(page.getByRole("button", { name: "Load earlier" }).elements()).toHaveLength(0);
  });

  it("texto puro: markup and markdown stay literal", async () => {
    const hostile = '<script>window.__pwned = true</script> **bold** <img src=x onerror="1">';
    harness.readHostedBots.mockResolvedValue(
      conversationPage("general", [message("x1", hostile)], null),
    );
    await mount();
    await expect.element(page.getByText(hostile)).toBeVisible();
    const row = document.querySelector<HTMLElement>("[data-message-id='x1']")!;
    expect(row.querySelector("script, img, strong")).toBeNull();
    expect((window as { __pwned?: boolean }).__pwned).toBeUndefined();
  });

  it("offers only channels the owner can read and switches between them", async () => {
    await mount();
    await expect.element(page.getByText("fourth")).toBeVisible();
    expect(page.getByRole("button", { name: "#secret" }).elements()).toHaveLength(0);
    await page.getByRole("button", { name: "#ops" }).click();
    await expect.element(page.getByText("ops message")).toBeVisible();
    expect(renderedMessageIds()).toEqual(["o1"]);
  });
});
