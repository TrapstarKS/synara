// FILE: EnvironmentUsageSection.remote.test.tsx
// Purpose: For a thread on another paired computer the Usage section never lists this
//          computer's provider accounts; it shows only the thread's own rate-limit warning.
// Layer: Component test

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { EnvironmentUsageSection } from "./EnvironmentUsageSection";

describe("EnvironmentUsageSection for a remote chat", () => {
  // No QueryClientProvider is mounted: reading this computer's usage or settings would throw.
  it("renders nothing without a rate-limit warning", () => {
    expect(renderToStaticMarkup(<EnvironmentUsageSection provider="claudeAgent" remote />)).toBe(
      "",
    );
  });

  it("shows only the thread's own rate-limit warning", () => {
    const html = renderToStaticMarkup(
      <EnvironmentUsageSection
        provider="claudeAgent"
        remote
        rateLimitStatus={{ status: "rejected" }}
      />,
    );
    expect(html).toContain('data-testid="environment-remote-usage-row"');
    expect(html).toContain("Claude");
  });
});
