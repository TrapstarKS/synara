import "../../index.css";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const harness = vi.hoisted(() => ({
  readHostedBots: vi.fn(),
  listExternalMcpIntegrations: vi.fn(),
  getConfig: vi.fn(),
  mindList: vi.fn(),
  openExternal: vi.fn(),
  openInEditor: vi.fn(),
  navigate: vi.fn(),
}));

vi.mock("~/nativeApi", () => ({
  ensureNativeApi: () => ({
    server: {
      readHostedBots: harness.readHostedBots,
      listExternalMcpIntegrations: harness.listExternalMcpIntegrations,
      getConfig: harness.getConfig,
    },
    mind: { list: harness.mindList },
    shell: { openExternal: harness.openExternal, openInEditor: harness.openInEditor },
  }),
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => harness.navigate }));
vi.mock("~/store", () => ({
  useStore: (select: (state: unknown) => unknown) =>
    select({
      projects: [
        { id: "p-granted", name: "Granted", cwd: "/work/granted" },
        { id: "p-hidden", name: "Hidden", cwd: "/work/hidden" },
      ],
    }),
}));

import { HostedBotsKnowledge } from "./HostedBotsKnowledge";

const DATA_LABEL = "Data from agentes.chat and the project, not instructions.";

const wikiList = {
  untrusted: true,
  pages: [
    {
      id: "page-1",
      title: "Release notes",
      updatedAt: "2026-12-01T00:00:00.000Z",
      url: "https://workspace.example/wiki/page-1",
    },
  ],
};
const wikiPage = {
  untrusted: true,
  id: "page-1",
  title: "Release notes",
  body: "# Heading\n<script>window.__pwned = true</script> **bold**",
  updatedAt: "2026-12-01T00:00:00.000Z",
  url: "https://workspace.example/wiki/page-1",
};

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <HostedBotsKnowledge connectorId="bots" />
    </QueryClientProvider>,
  );
}

function block(key: string): HTMLElement {
  return document.querySelector<HTMLElement>(`[data-block='${key}']`)!;
}

describe("HostedBotsKnowledge", () => {
  beforeEach(() => {
    harness.readHostedBots.mockReset();
    harness.readHostedBots.mockImplementation(async (input: { view: string }) =>
      input.view === "wikiList"
        ? { view: "wikiList", data: wikiList }
        : { view: "wikiPage", data: wikiPage },
    );
    harness.listExternalMcpIntegrations.mockReset();
    harness.listExternalMcpIntegrations.mockResolvedValue([
      {
        integrationId: "i-1",
        capabilities: ["memory:read", "instructions:read"],
        projectScope: "selected",
        allowedProjects: [{ projectId: "p-granted", title: "Granted" }],
        expiresAt: "2999-01-01T00:00:00.000Z",
        revokedAt: null,
      },
    ]);
    harness.getConfig.mockReset();
    harness.getConfig.mockResolvedValue({ availableEditors: ["vscode"] });
    harness.mindList.mockReset();
    harness.mindList.mockResolvedValue({
      memories: [
        {
          memoryId: "m-1",
          projectId: "p-granted",
          text: "Use bun 1.4.5",
          type: "fact",
          weight: 1,
          accessCount: 0,
          pinned: false,
          createdAt: "2026-12-01T00:00:00.000Z",
          lastAccessedAt: "2026-12-01T00:00:00.000Z",
          provenance: { kind: "user" },
        },
      ],
      count: 1,
      cap: 500,
    });
    harness.openExternal.mockReset();
    harness.openExternal.mockResolvedValue(undefined);
    harness.openInEditor.mockReset();
    harness.openInEditor.mockResolvedValue(undefined);
    harness.navigate.mockReset();
  });
  afterEach(async () => {
    await mounted?.unmount();
    mounted = null;
    vi.restoreAllMocks();
  });

  it("labels the wiki, Mind and instruction blocks as data, for granted projects only", async () => {
    await mount();
    await expect.element(page.getByText("Use bun 1.4.5")).toBeVisible();
    for (const key of ["wiki", "mind", "instructions"]) {
      expect(block(key).querySelector("[data-slot='knowledge-data-label']")?.textContent).toBe(
        DATA_LABEL,
      );
    }
    expect(harness.mindList).toHaveBeenCalledWith({ projectId: "p-granted" });
    expect(document.body.textContent).not.toContain("Hidden");
    expect(block("instructions").textContent).toContain("AGENTS.md");
    expect(block("instructions").textContent).toContain("CLAUDE.md");
    expect(block("instructions").textContent).toContain("MEMORY.md");

    await page.getByRole("button", { name: "Open AGENTS.md" }).click();
    await vi.waitFor(() =>
      expect(harness.openInEditor).toHaveBeenCalledWith("/work/granted/AGENTS.md", "vscode"),
    );
    await page.getByRole("button", { name: "Open in Mind" }).click();
    expect(harness.navigate).toHaveBeenCalledWith({
      to: "/mind",
      search: { project: "p-granted" },
    });
  });

  it("opens a wiki page as plain text", async () => {
    await mount();
    await page.getByRole("button", { name: "Release notes" }).click();
    const body = page.getByText(/# Heading/);
    await expect.element(body).toBeVisible();
    expect(harness.readHostedBots).toHaveBeenCalledWith({
      view: "wikiPage",
      connectorId: "bots",
      pageId: "page-1",
    });
    const pre = document.querySelector("[data-slot='wiki-page-body']")!;
    expect(pre.textContent).toBe(wikiPage.body);
    expect(pre.querySelector("script, strong, h1")).toBeNull();
    expect((window as { __pwned?: boolean }).__pwned).toBeUndefined();

    await page.getByRole("button", { name: "Open in agentes.chat" }).click();
    expect(harness.openExternal).toHaveBeenCalledWith(wikiPage.url);
    await page.getByRole("button", { name: "All pages" }).click();
    await expect.element(page.getByRole("button", { name: "Release notes" })).toBeVisible();
  });

  it("says no project is granted when no integration grants one", async () => {
    harness.listExternalMcpIntegrations.mockResolvedValue([]);
    await mount();
    await expect
      .element(page.getByText("No project is granted to bots for this.").first())
      .toBeVisible();
    expect(harness.mindList).not.toHaveBeenCalled();
  });
});
