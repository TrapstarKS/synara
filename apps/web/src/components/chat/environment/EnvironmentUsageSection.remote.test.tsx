// FILE: EnvironmentUsageSection.remote.test.tsx
// Purpose: For a thread on another paired computer the Usage section never lists this
//          computer's provider accounts; with nothing read from the owner yet it shows only the
//          thread's own rate-limit warning.
// Layer: Component test

import { EnvironmentId } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const request = vi.hoisted(() => vi.fn());
vi.mock("~/lib/peers/EnvironmentApiProvider", () => ({
  useEnvironmentApi: () => ({ kind: "peer", environmentId: "env-peer", request }),
}));

import { EnvironmentUsageSection } from "./EnvironmentUsageSection";

function render(element: React.ReactElement): string {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderToStaticMarkup(
    <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>,
  );
}

describe("EnvironmentUsageSection for a remote chat", () => {
  afterEach(() => {
    request.mockReset();
  });

  // Nothing is read from this computer: the server settings and usage queries are not mounted.
  it("renders nothing without a rate-limit warning or any usage read from the owner", () => {
    expect(render(<EnvironmentUsageSection provider="claudeAgent" remote />)).toBe("");
  });

  it("shows only the thread's own rate-limit warning until the owner's accounts arrive", () => {
    const html = render(
      <EnvironmentUsageSection
        provider="claudeAgent"
        remote
        rateLimitStatus={{ status: "rejected" }}
      />,
    );
    expect(html).toContain('data-testid="environment-remote-usage-row"');
    expect(html).toContain("Claude");
  });

  it("lists the owner's accounts from the owner's own catalog and usage, not this computer's", () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["peer-composer-catalog", PEER], {
      orchestraMode: true,
      providers: [
        {
          instanceId: "claudeAgent",
          driver: "claudeAgent",
          enabled: true,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: "2026-12-10T00:00:00.000Z",
        },
        {
          instanceId: "claude_work",
          driver: "claudeAgent",
          displayName: "Work",
          enabled: true,
          status: "ready",
          available: true,
          authStatus: "authenticated",
          checkedAt: "2026-12-10T00:00:00.000Z",
        },
      ],
    });
    queryClient.setQueryData(
      ["peer-provider-usage", PEER, "claudeAgent"],
      [
        {
          provider: "claudeAgent",
          instanceId: "claude_work",
          updatedAt: "2026-12-10T12:00:00.000Z",
          limits: [{ window: "5h", usedPercent: 30 }],
          usageLines: [],
          source: "peer",
          status: "ok",
        },
      ],
    );
    const html = renderToStaticMarkup(
      <QueryClientProvider client={queryClient}>
        <EnvironmentUsageSection provider="claudeAgent" activeInstanceId="claude_work" remote />
      </QueryClientProvider>,
    );
    expect(html).toContain("Claude · Work");
    expect(html).not.toContain("environment-remote-usage-row");
  });
});
