import "../../index.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";

import { useComposerDraftStore } from "~/composerDraftStore";
import { serverQueryKeys } from "~/lib/serverReactQuery";

import { DefaultOrchestraWorkerRow } from "./DefaultOrchestraWorkerRow";

const clients: QueryClient[] = [];
function mount(orchestraMode: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  client.setQueryData(serverQueryKeys.config(), { orchestraMode } as never);
  return render(
    <QueryClientProvider client={client}>
      <DefaultOrchestraWorkerRow />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  document.body.innerHTML = "";
});

const resetButton = () => page.getByRole("button", { name: /^Reset Orchestra worker/ });
const workerTrigger = () => page.getByRole("button", { name: "Change Orchestra worker" });

describe("default Orchestra worker row", () => {
  it("shows the default worker in the worker picker and resets it to Off", async () => {
    useComposerDraftStore
      .getState()
      .setStickyOrchestraWorker({ provider: "codex", model: "gpt-5.4" });
    await mount(true);
    await expect.element(workerTrigger()).toHaveTextContent(/^Worker5\.4/u);

    await resetButton().click();
    await expect.element(workerTrigger()).toHaveTextContent("WorkerOff");
    expect(useComposerDraftStore.getState().stickyOrchestraWorker).toBeNull();
    await expect.element(resetButton()).not.toBeInTheDocument();
  });

  it("picks Off from the worker picker", async () => {
    useComposerDraftStore
      .getState()
      .setStickyOrchestraWorker({ provider: "codex", model: "gpt-5.4" });
    await mount(true);
    await workerTrigger().click();
    await page.getByRole("menuitem", { name: /^Off/u }).click();
    expect(useComposerDraftStore.getState().stickyOrchestraWorker).toBeNull();
    await expect.element(workerTrigger()).toHaveTextContent("WorkerOff");
  });

  it("shows Off without a reset when no worker is chosen", async () => {
    await mount(true);
    await expect.element(workerTrigger()).toHaveTextContent("WorkerOff");
    await expect.element(resetButton()).not.toBeInTheDocument();
  });

  it("is hidden when the server does not support Orchestra", async () => {
    await mount(false);
    await expect
      .element(page.getByTestId("default-orchestra-worker-value"))
      .not.toBeInTheDocument();
  });
});
