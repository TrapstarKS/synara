import "../../index.css";
import {
  EnvironmentId,
  ORCHESTRATION_WS_METHODS,
  ProjectId,
  WS_METHODS,
  type ModelSelection,
  type PeersListResult,
} from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  registerLocalEnvironment,
  resetEnvironmentRegistry,
} from "~/lib/peers/environmentRegistry";
import type { OpenPeerRequest } from "~/lib/peers/peerThreadCreate";
import { emptyCatalog, type ProjectCatalog } from "~/lib/projectCatalog/model";
import { PeerThreadPicker } from "./PeerThreadPicker";

const PEER = EnvironmentId.makeUnsafe("env-peer");
const selection = {
  provider: "claudeAgent",
  instanceId: "claudeAgent",
  model: "claude-opus-5-5",
} as ModelSelection;
const peersList: PeersListResult = {
  peers: [
    {
      id: "peer-1",
      name: "Build Linux",
      os: "Linux",
      route: "tailnet",
      environmentId: PEER,
      state: "online",
      lastSeenAt: null,
    },
  ],
};
const remoteProject = (id: string, title: string) => ({
  id: ProjectId.makeUnsafe(id),
  kind: "project",
  title,
  workspaceRoot: `/srv/${id}`,
  defaultModelSelection: selection,
  scripts: [],
  isPinned: false,
  spaceId: null,
  additionalFolders: [],
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: "2026-12-09T00:00:00.000Z",
});
const catalog: ProjectCatalog = {
  ...emptyCatalog(),
  checkouts: [
    {
      environmentId: PEER,
      projectId: "remote-app",
      name: "app",
      cwd: "/srv/app",
      hostName: "Build Linux",
      channel: "tailnet",
      observedAt: "2026-12-09T00:00:00.000Z",
      repositoryUrls: ["https://github.com/acme/app"],
    },
  ],
};

const fixture = vi.hoisted(() => ({
  listPeers: vi.fn(),
  request: vi.fn(),
  dispose: vi.fn(),
  navigate: vi.fn(),
}));
const openPeerRequest: OpenPeerRequest = () => ({
  request: fixture.request as never,
  dispose: fixture.dispose,
});
let queryClient: QueryClient;

beforeEach(() => {
  vi.resetAllMocks();
  resetEnvironmentRegistry();
  fixture.listPeers.mockResolvedValue(peersList);
  fixture.request.mockImplementation(async (method: string) => {
    if (method === ORCHESTRATION_WS_METHODS.getShellSnapshot)
      return {
        projects: [remoteProject("remote-app", "App"), remoteProject("remote-docs", "Docs")],
      };
    if (method === WS_METHODS.serverGetEnvironment)
      return { capabilities: { repositoryIdentity: true } };
    if (method === WS_METHODS.providerListModels)
      return { models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }] };
    if (method === ORCHESTRATION_WS_METHODS.dispatchCommand) return { sequence: 1 };
    throw new Error(`unexpected ${method}`);
  });
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  queryClient.clear();
  resetEnvironmentRegistry();
});

async function renderPicker(sourceRepositoryUrls: string[] = []) {
  const readCatalog = () =>
    sourceRepositoryUrls.length === 0
      ? catalog
      : {
          ...catalog,
          checkouts: [
            ...catalog.checkouts,
            {
              ...catalog.checkouts[0]!,
              environmentId: "env-local",
              projectId: "local-app",
              repositoryUrls: sourceRepositoryUrls,
            },
          ],
        };
  return render(
    <QueryClientProvider client={queryClient}>
      <PeerThreadPicker
        sourceProject={{ id: "local-app", defaultModelSelection: null }}
        listPeers={fixture.listPeers}
        openPeerRequest={openPeerRequest}
        readCatalog={readCatalog}
        navigate={fixture.navigate}
      />
    </QueryClientProvider>,
  );
}

it("renders nothing without paired computers", async () => {
  fixture.listPeers.mockResolvedValue({ peers: [] });
  const result = await renderPicker();
  await expect.poll(() => fixture.listPeers.mock.calls.length).toBe(1);
  await expect.element(result.container).toHaveTextContent("");
});

it("creates the thread on the chosen computer and opens it in this window", async () => {
  await renderPicker();
  await page.getByRole("button", { name: "Start a thread on: This computer" }).click();
  await page.getByRole("menuitem", { name: /Build Linux/ }).click();
  await page.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "Docs" }).click();
  await expect.element(page.getByRole("combobox", { name: "Model" })).toHaveTextContent("Opus 5.5");
  await page.getByRole("button", { name: "Start thread" }).click();
  await expect.poll(() => fixture.navigate.mock.calls.length).toBe(1);
  const dispatch = fixture.request.mock.calls.find(
    ([method]) => method === ORCHESTRATION_WS_METHODS.dispatchCommand,
  );
  const [, payload] = dispatch ?? [];
  const { command } = payload as { command: Record<string, unknown> };
  expect(command).toMatchObject({
    type: "thread.create",
    projectId: "remote-docs",
    runtimeMode: "approval-required",
    worktreePath: null,
    modelSelection: selection,
  });
  expect(command).not.toHaveProperty("workingDirectory");
  expect(fixture.navigate).toHaveBeenCalledWith(
    `/computers/env-peer/${encodeURIComponent(String(command.threadId))}`,
  );
});

it("suggests the project with the same repository and waits for confirmation", async () => {
  registerLocalEnvironment(EnvironmentId.makeUnsafe("env-local"));
  await renderPicker(["git@github.com:acme/app.git"]);
  await page.getByRole("button", { name: "Start a thread on: This computer" }).click();
  await page.getByRole("menuitem", { name: /Build Linux/ }).click();
  await expect.element(page.getByText("Same repository: App")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Start thread" })).toBeDisabled();
  await page.getByRole("button", { name: "Use", exact: true }).click();
  await expect.element(page.getByRole("combobox", { name: "Project" })).toHaveTextContent("App");
  await expect.element(page.getByRole("button", { name: "Start thread" })).toBeEnabled();
});

it("reports a refused create and keeps the choice", async () => {
  fixture.request.mockImplementation(async (method: string) => {
    if (method === ORCHESTRATION_WS_METHODS.dispatchCommand) throw new Error("denied");
    if (method === ORCHESTRATION_WS_METHODS.getShellSnapshot)
      return { projects: [remoteProject("remote-docs", "Docs")] };
    if (method === WS_METHODS.serverGetEnvironment)
      return { capabilities: { repositoryIdentity: false } };
    return { models: [{ slug: "claude-opus-5-5", name: "Opus 5.5" }] };
  });
  await renderPicker();
  await page.getByRole("button", { name: "Start a thread on: This computer" }).click();
  await page.getByRole("menuitem", { name: /Build Linux/ }).click();
  await page.getByRole("combobox", { name: "Project" }).click();
  await page.getByRole("option", { name: "Docs" }).click();
  await page.getByRole("button", { name: "Start thread" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Could not start the thread on that computer.");
  expect(fixture.navigate).not.toHaveBeenCalled();
});
