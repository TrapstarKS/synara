import "../index.css";

import {
  MIND_MEMORY_TEXT_MAX_CHARS,
  MindMemoryId,
  ProjectId,
  type MindCreateInput,
  type MindMemory,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

const PROJECT_ID = ProjectId.makeUnsafe("project-1");

const api = vi.hoisted(() => ({
  memories: [] as MindMemory[],
  list: vi.fn(),
  search: vi.fn(),
  profileGet: vi.fn(),
  create: vi.fn(),
}));

const ONE_PROJECT = [{ id: "project-1", name: "Synara" }];

const router = vi.hoisted(() => ({
  projects: [] as { id: string; name: string }[],
  search: {} as { project?: string },
  navigate: vi.fn(),
}));

vi.mock("@tanstack/react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tanstack/react-router")>()),
  useSearch: () => router.search,
  useNavigate: () => router.navigate,
}));
vi.mock("~/nativeApi", () => ({ ensureNativeApi: () => ({ mind: api }) }));
vi.mock("~/store", () => ({
  useStore: (select: (state: { projects: { id: string; name: string }[] }) => unknown) =>
    select({ projects: router.projects }),
}));
vi.mock("~/components/SidebarHeaderNavigationControls", () => ({
  SidebarHeaderNavigationControls: () => null,
}));
vi.mock("~/components/RouteInsetSurface", () => ({
  RouteInsetSurface: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock("~/hooks/useDesktopTopBarGutter", () => ({
  useDesktopTopBarTrafficLightGutterClassName: () => "",
  useDesktopTopBarWindowControlsGutterClassName: () => "",
}));

import { toastManager } from "~/components/ui/toast";
import { Route } from "~/routes/_chat.mind.index";

const MindRouteView = Route.options.component!;

let mounted: { unmount(): void | Promise<void> } | null = null;

async function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  mounted = await render(
    <QueryClientProvider client={client}>
      <MindRouteView />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  router.projects = ONE_PROJECT;
  router.search = {};
  router.navigate.mockReset();
  api.memories = [];
  api.list.mockImplementation(async () => ({
    memories: api.memories,
    count: api.memories.length,
    cap: 200,
  }));
  api.search.mockResolvedValue({ memories: [], count: 0, cap: 200 });
  api.profileGet.mockResolvedValue(null);
  // Mirrors the server contract: text past the limit is rejected.
  api.create.mockImplementation(async (input: MindCreateInput) => {
    if (input.text.length > MIND_MEMORY_TEXT_MAX_CHARS) {
      throw new Error("Memory text must be at most 500 characters.");
    }
    const memoryId = MindMemoryId.makeUnsafe(`memory-${api.memories.length + 1}`);
    api.memories = [
      ...api.memories,
      {
        memoryId,
        projectId: input.projectId,
        text: input.text,
        type: input.type ?? "semantic",
        weight: 0.5,
        accessCount: 0,
        pinned: false,
        createdAt: new Date().toISOString(),
        lastAccessedAt: new Date().toISOString(),
        provenance: { kind: "user" },
      },
    ];
    return { memoryId, created: true };
  });
});

afterEach(async () => {
  await mounted?.unmount();
  mounted = null;
  vi.restoreAllMocks();
});

describe("Mind route", () => {
  it("opens filtered to the project from the project menu link", async () => {
    // Chips only render with more than one project to choose from.
    router.projects = [...ONE_PROJECT, { id: "project-2", name: "Other" }];
    router.search = { project: "project-1" };
    await mount();

    await expect.element(page.getByRole("button", { name: "Synara", pressed: true })).toBeVisible();
    expect(api.list).toHaveBeenCalledWith({ projectId: PROJECT_ID });

    // Clearing the filter rewrites the URL instead of holding a local copy.
    await page.getByRole("button", { name: "All", pressed: false }).click();
    expect(router.navigate).toHaveBeenCalledWith({ to: "/mind", search: {}, replace: true });
  });

  it("saves a memory and shows it", async () => {
    await mount();
    await page.getByRole("button", { name: "New memory" }).click();
    await page.getByRole("textbox", { name: "New memory text" }).fill("Releases ship on Fridays");
    await page.getByRole("combobox", { name: "New memory type" }).selectOptions("decision");
    await page.getByRole("button", { name: "Save memory" }).click();

    // The saved row appears (its edit action) and the editor collapses.
    await expect.element(page.getByRole("button", { name: "Edit memory" })).toBeVisible();
    await expect
      .element(page.getByRole("textbox", { name: "New memory text" }))
      .not.toBeInTheDocument();
    expect(
      page
        .getByText("Releases ship on Fridays")
        .elements()
        .some((element) => element.tagName === "SPAN"),
    ).toBe(true);
    expect(api.create).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      text: "Releases ship on Fridays",
      type: "decision",
    });
  });

  it("shows the server error for text past the limit and keeps the draft", async () => {
    const toast = vi.spyOn(toastManager, "add");
    await mount();
    await page.getByRole("button", { name: "New memory" }).click();
    const tooLong = "x".repeat(MIND_MEMORY_TEXT_MAX_CHARS + 1);
    await page.getByRole("textbox", { name: "New memory text" }).fill(tooLong);
    await page.getByRole("button", { name: "Save memory" }).click();

    await expect
      .poll(() => toast.mock.calls.at(-1)?.[0])
      .toMatchObject({ type: "error", title: "Memory text must be at most 500 characters." });
    await expect
      .element(page.getByRole("textbox", { name: "New memory text" }))
      .toHaveValue(tooLong);
    expect(api.memories).toEqual([]);
  });
});
