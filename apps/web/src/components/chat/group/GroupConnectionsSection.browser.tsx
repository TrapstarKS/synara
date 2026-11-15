import "~/index.css";

import { page } from "vitest/browser";
import { describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";

import { GroupConnectionsSection } from "./GroupConnectionsSection";

vi.mock("~/components/settings/McpConnectorsSettingsPanel", () => ({
  McpConnectorsSettingsPanel: () => <div data-testid="global-connectors-manager" />,
}));

describe("GroupConnectionsSection", () => {
  it("keeps dashboard usage global unless bot settings are supplied", async () => {
    await render(<GroupConnectionsSection showHeading={false} />);

    await expect.element(page.getByTestId("global-connectors-manager")).toBeInTheDocument();
    await expect
      .element(page.getByRole("radiogroup", { name: "Bot connector access" }))
      .not.toBeInTheDocument();
  });
});
