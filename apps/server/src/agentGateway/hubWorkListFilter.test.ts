import { ThreadId, type HubWorkItem, type HubWorkState } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  HUB_WORK_DEFAULT_PAGE,
  HUB_WORK_DEFAULT_RECENT,
  selectHubWorkItems,
} from "./hubWorkListFilter";

const item = (index: number, state: HubWorkState): HubWorkItem => ({
  id: `hub-work:${String(index).padStart(4, "0")}`,
  sourceThreadId: ThreadId.makeUnsafe("coordinator"),
  sourceMessageId: null,
  title: `Task ${index}`,
  workerThreadId: null,
  state,
  queueReason: null,
  resultSummary: null,
  progress: null,
  revision: 0,
  createdAt: "2026-12-09T00:00:00.000Z",
  updatedAt: new Date(Date.parse("2026-12-09T00:00:00.000Z") + index * 1_000).toISOString(),
});

// A Hub like the one that returned ~800 KB: hundreds of settled cards, a few live ones.
const items: HubWorkItem[] = [
  ...Array.from({ length: 300 }, (_, index) => item(index, "cancelled")),
  ...Array.from({ length: 260 }, (_, index) => item(300 + index, "idle")),
  item(600, "working"),
  item(601, "queued"),
  item(10, "waiting"),
];

describe("selectHubWorkItems", () => {
  it("without arguments lists live cards and only the most recent others", () => {
    const result = selectHubWorkItems(items, {});
    const live = result.workItems.filter((entry) =>
      ["queued", "starting", "working", "waiting"].includes(entry.state),
    );
    expect(live.map((entry) => entry.id).toSorted()).toEqual(
      ["hub-work:0010", "hub-work:0600", "hub-work:0601"].toSorted(),
    );
    expect(result.workItems).toHaveLength(3 + HUB_WORK_DEFAULT_RECENT);
    expect(result.workItems.filter((entry) => entry.state === "idle")).toHaveLength(
      HUB_WORK_DEFAULT_RECENT,
    );
    expect(result).toMatchObject({
      totalCount: items.length,
      omittedCount: items.length - 3 - HUB_WORK_DEFAULT_RECENT,
    });
  });

  it("filters by state and pages newest first with a cursor", () => {
    const first = selectHubWorkItems(items, { states: ["cancelled"] });
    expect(first.workItems).toHaveLength(HUB_WORK_DEFAULT_PAGE);
    expect(first.workItems[0]!.id).toBe("hub-work:0299");
    expect(first.totalCount).toBe(300);
    const seen = new Set(first.workItems.map((entry) => entry.id));
    let cursor = first.nextCursor;
    while (cursor !== undefined) {
      const page = selectHubWorkItems(items, { states: ["cancelled"], limit: 200, cursor });
      for (const entry of page.workItems) seen.add(entry.id);
      cursor = page.nextCursor;
    }
    expect(seen.size).toBe(300);
  });

  it("reads exact cards by id, whatever their state", () => {
    const result = selectHubWorkItems(items, { workItemIds: ["hub-work:0001", "hub-work:0600"] });
    expect(result.workItems.map((entry) => entry.id)).toEqual(["hub-work:0600", "hub-work:0001"]);
    expect(result).not.toHaveProperty("nextCursor");
  });

  it("rejects invalid arguments", () => {
    expect(() => selectHubWorkItems(items, { states: ["done"] })).toThrow("states accepts");
    expect(() => selectHubWorkItems(items, { states: ["idle"], limit: 0 })).toThrow("limit");
    expect(() => selectHubWorkItems(items, { states: ["idle"], cursor: "-1" })).toThrow("cursor");
  });
});
