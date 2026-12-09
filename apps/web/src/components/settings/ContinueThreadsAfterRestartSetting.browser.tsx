import "../../index.css";

import { DEFAULT_SERVER_SETTINGS_VIEW } from "@synara/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { render } from "vitest-browser-react";
import { serverQueryKeys } from "~/lib/serverReactQuery";

const harness = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("~/nativeApi", () => ({
  // The usage-limit capability is absent; the restart toggle must not depend on it.
  readNativeApiServerCapability: () => false,
  onNativeApiServerCapabilitiesChange: () => () => undefined,
  ensureNativeApi: () => ({ server: { updateSettings: harness.update } }),
}));

import { ContinueThreadsAfterRestartSetting } from "./UsageLimitRecoverySetting";

const clients: QueryClient[] = [];
function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  client.setQueryData(serverQueryKeys.settings(), DEFAULT_SERVER_SETTINGS_VIEW);
  return render(
    <QueryClientProvider client={client}>
      <ContinueThreadsAfterRestartSetting />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  harness.update.mockReset();
  harness.update.mockImplementation(async (patch) => ({
    ...DEFAULT_SERVER_SETTINGS_VIEW,
    ...patch,
  }));
});
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
  document.body.innerHTML = "";
});

describe("continue threads after restart", () => {
  it("starts on and persists the choice on the owning server", async () => {
    await mount();
    const toggle = page.getByRole("switch", { name: "Continue threads after restart" });
    expect(toggle.element().getAttribute("aria-checked")).toBe("true");
    expect(harness.update).not.toHaveBeenCalled();
    await toggle.click();
    await vi.waitFor(() => expect(toggle.element().getAttribute("aria-checked")).toBe("false"));
    expect(harness.update).toHaveBeenCalledExactlyOnceWith({ continueThreadsAfterRestart: false });
    await toggle.click();
    await vi.waitFor(() => expect(toggle.element().getAttribute("aria-checked")).toBe("true"));
    expect(harness.update).toHaveBeenLastCalledWith({ continueThreadsAfterRestart: true });
  });

  it("keeps the server value when the update fails", async () => {
    harness.update.mockRejectedValue(new Error("offline"));
    await mount();
    const toggle = page.getByRole("switch", { name: "Continue threads after restart" });
    await toggle.click();
    await vi.waitFor(() => expect(harness.update).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(toggle.element().getAttribute("aria-disabled")).not.toBe("true"));
    expect(toggle.element().getAttribute("aria-checked")).toBe("true");
  });
});
