import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { OfflinePeerComputerNotice } from "./ExpiredSidechatNotice";
import { ThreadDetailHydrationState } from "./ThreadDetailHydrationState";

describe("offline peer computer chat", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("names the offline computer and says the thread is read-only", async () => {
    const screen = await render(<OfflinePeerComputerNotice computerName="Studio Mac" />);
    try {
      const notice = page.getByRole("status");
      await expect.element(notice).toHaveTextContent("Studio Mac is offline");
      await expect.element(notice).toHaveTextContent("read-only");
      expect(document.querySelector("button")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });

  it("shows an offline transcript placeholder with no retry", async () => {
    const screen = await render(
      <ThreadDetailHydrationState state="offline" onRetry={() => undefined} />,
    );
    try {
      await expect
        .element(page.getByText("This computer is offline", { exact: false }))
        .toBeVisible();
      expect(document.querySelector("button")).toBeNull();
    } finally {
      await screen.unmount();
    }
  });
});
