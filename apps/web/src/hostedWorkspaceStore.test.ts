import { describe, expect, it } from "vitest";
import { useHostedWorkspaceStore } from "./hostedWorkspaceStore";

describe("hosted workspace navigation", () => {
  it("keeps the current page on close and reissues repeated explicit destinations", () => {
    const store = useHostedWorkspaceStore.getState();
    store.remember("https://workspace.example/org/org-1/calendar");
    store.show("https://workspace.example/org/org-1/dm/agent/lodi");
    const first = useHostedWorkspaceStore.getState().navigationVersion;
    store.show("https://workspace.example/org/org-1/dm/agent/lodi");
    expect(useHostedWorkspaceStore.getState().navigationVersion).toBe(first + 1);
    store.close();
    expect(useHostedWorkspaceStore.getState()).toMatchObject({
      open: false,
      targetUrl: null,
      currentUrl: "https://workspace.example/org/org-1/calendar",
    });
  });
});
