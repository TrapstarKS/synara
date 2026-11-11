import { QueryClient } from "@tanstack/react-query";
import { beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  hasUnsaved: vi.fn(),
  flushEditors: vi.fn(),
  persist: vi.fn(),
}));
vi.mock("../storage", () => ({ flushDeferredStorage: mocks.persist }));
vi.mock("../workspaceEditorSession", () => ({
  hasUnsavedWorkspaceEditors: mocks.hasUnsaved,
  flushWorkspaceEditors: mocks.flushEditors,
}));

import { prepareRemoteComputerNavigation } from "./remoteComputerNavigation";

beforeEach(() => {
  vi.resetAllMocks();
  mocks.hasUnsaved.mockReturnValue(false);
  mocks.flushEditors.mockResolvedValue(true);
});

it("persists deferred drafts without an unnecessary editor request", async () => {
  await expect(prepareRemoteComputerNavigation(new QueryClient())).resolves.toBe(true);
  expect(mocks.flushEditors).not.toHaveBeenCalled();
  expect(mocks.persist).toHaveBeenCalledOnce();
});

it("waits for editor writes before persisting and allowing navigation", async () => {
  mocks.hasUnsaved.mockReturnValue(true);
  let finish: ((saved: boolean) => void) | undefined;
  mocks.flushEditors.mockImplementation(
    () => new Promise<boolean>((resolve) => (finish = resolve)),
  );
  const client = new QueryClient();
  const pending = prepareRemoteComputerNavigation(client);
  expect(mocks.persist).not.toHaveBeenCalled();
  expect(mocks.flushEditors).toHaveBeenCalledWith(client);
  finish!(true);
  await expect(pending).resolves.toBe(true);
  expect(mocks.persist).toHaveBeenCalledOnce();
});

it("keeps the current computer open when an editor save fails", async () => {
  mocks.hasUnsaved.mockReturnValue(true);
  mocks.flushEditors.mockResolvedValue(false);
  await expect(prepareRemoteComputerNavigation(new QueryClient())).resolves.toBe(false);
  expect(mocks.persist).not.toHaveBeenCalled();
});

it("does not allow navigation when deferred draft persistence throws", async () => {
  mocks.persist.mockImplementation(() => {
    throw new Error("Storage full");
  });
  await expect(prepareRemoteComputerNavigation(new QueryClient())).rejects.toThrow("Storage full");
});
