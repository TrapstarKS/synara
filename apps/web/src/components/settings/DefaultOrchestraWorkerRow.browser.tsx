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

describe("default Orchestra worker row", () => {
  it("shows the default worker and clears it to Off", async () => {
    useComposerDraftStore
      .getState()
      .setStickyOrchestraWorker({ provider: "codex", model: "gpt-5.4" });
    await mount(true);
    const value = page.getByTestId("default-orchestra-worker-value");
    await expect.element(value).toHaveTextContent("GPT-5.4");

    await page.getByRole("button", { name: /Orchestra worker/ }).click();
    await expect.element(value).toHaveTextContent("Off");
    expect(useComposerDraftStore.getState().stickyOrchestraWorker).toBeNull();
    await expect
      .element(page.getByRole("button", { name: /Orchestra worker/ }))
      .not.toBeInTheDocument();
  });

  it("shows Off without a reset when no worker is chosen", async () => {
    await mount(true);
    await expect
      .element(page.getByTestId("default-orchestra-worker-value"))
      .toHaveTextContent("Off");
    await expect
      .element(page.getByRole("button", { name: /Orchestra worker/ }))
      .not.toBeInTheDocument();
  });

  it("is hidden when the server does not support Orchestra", async () => {
    await mount(false);
    await expect
      .element(page.getByTestId("default-orchestra-worker-value"))
      .not.toBeInTheDocument();
  });
});
