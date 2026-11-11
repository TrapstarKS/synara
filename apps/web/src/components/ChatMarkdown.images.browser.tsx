import "../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { CSSProperties, ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { render } from "vitest-browser-react";

import type { ChatImageAttachment } from "~/types";
import ChatMarkdown from "./ChatMarkdown";

const image = (id: string): ChatImageAttachment => ({
  type: "image",
  id,
  name: `${id}.png`,
  mimeType: "image/png",
  sizeBytes: 123,
  previewUrl: `/attachments/${id}.png`,
});

async function mount(children: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{children}</QueryClientProvider>);
}

describe("ChatMarkdown image references", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("opens only the selected message's images and uses the selected theme color", async () => {
    const firstOpen = vi.fn();
    const secondOpen = vi.fn();
    const first = image("first");
    const second = image("second");
    const third = image("third");
    const mounted = await mount(
      <div style={{ "--primary": "rgb(193, 53, 111)" } as CSSProperties}>
        <section data-testid="first-message">
          <ChatMarkdown
            text="Compare [image2] with [image1]"
            cwd={undefined}
            variant="user"
            imageAttachments={[first, second]}
            onImageExpand={firstOpen}
          />
        </section>
        <section data-testid="second-message">
          <ChatMarkdown
            text="Another [image1]"
            cwd={undefined}
            variant="user"
            imageAttachments={[third]}
            onImageExpand={secondOpen}
          />
        </section>
      </div>,
    );
    const firstChip = document.querySelector<HTMLButtonElement>(
      '[data-testid="first-message"] [data-image-reference="[image2]"]',
    )!;
    expect(getComputedStyle(firstChip).color).toBe("rgb(193, 53, 111)");
    await userEvent.click(firstChip);
    expect(firstOpen).toHaveBeenCalledExactlyOnceWith({
      images: [
        { src: first.previewUrl, name: first.name },
        { src: second.previewUrl, name: second.name },
      ],
      index: 1,
    });
    expect(secondOpen).not.toHaveBeenCalled();
    await userEvent.click(
      document.querySelector<HTMLButtonElement>(
        '[data-testid="second-message"] [data-image-reference="[image1]"]',
      )!,
    );
    expect(secondOpen).toHaveBeenCalledExactlyOnceWith({
      images: [{ src: third.previewUrl, name: third.name }],
      index: 0,
    });
    await mounted.unmount();
  });

  it("keeps code literal and disables missing image references", async () => {
    const mounted = await mount(
      <ChatMarkdown
        text={"Missing [image9]. Inline `[image1]`.\n\n```text\n[image1]\n```"}
        cwd={undefined}
        variant="user"
        imageAttachments={[image("first")]}
        onImageExpand={vi.fn()}
      />,
    );
    const chips = document.querySelectorAll<HTMLButtonElement>("[data-image-reference]");
    expect(chips).toHaveLength(1);
    expect(chips[0]?.textContent).toBe("[image9]");
    expect(chips[0]?.disabled).toBe(true);
    expect(Array.from(document.querySelectorAll("code"), (code) => code.textContent)).toEqual([
      "[image1]",
      "[image1]\n",
    ]);
    await mounted.unmount();
  });

  it("does not decorate assistant text or attach another message's images", async () => {
    const mounted = await mount(
      <ChatMarkdown
        text="[image1]"
        cwd={undefined}
        imageAttachments={[image("assistant")]}
        onImageExpand={vi.fn()}
      />,
    );
    expect(document.querySelector("[data-image-reference]")).toBeNull();
    expect(document.body.textContent).toContain("[image1]");
    await mounted.unmount();
  });
});
