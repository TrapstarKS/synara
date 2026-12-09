import { TodoMissionId, type TodoMission } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { buildTaskRowContextMenu, missionIdOfMenuAction } from "./taskRowContextMenu";

it("keeps the linked chat reachable without offering unlink until delegation settles", () => {
  const starting = buildTaskRowContextMenu({
    isDelegated: true,
    isDone: false,
    hasLink: true,
    canUnlink: false,
  });
  expect(starting.some((item) => item.id === "open-chat")).toBe(true);
  expect(starting.some((item) => item.id === "unlink-chat")).toBe(false);
  expect(starting.some((item) => item.id === "delegate")).toBe(false);
  const settled = buildTaskRowContextMenu({
    isDelegated: true,
    isDone: false,
    hasLink: true,
    canUnlink: true,
  });
  expect(settled.some((item) => item.id === "unlink-chat")).toBe(true);
});

const mission = (id: string, title: string, completedAt: string | null = null): TodoMission => ({
  id: TodoMissionId.makeUnsafe(id),
  title,
  notes: "",
  projectId: null,
  completedAt,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
});
const plain = { isDelegated: false, isDone: false, hasLink: false, canUnlink: true };

describe("moving a to-do between missions", () => {
  it("offers nothing without missions", () => {
    const items = buildTaskRowContextMenu(plain);
    expect(items.some((item) => item.id.includes("mission"))).toBe(false);
  });

  it("groups several open missions under one row, leaving finished ones out", () => {
    const items = buildTaskRowContextMenu({
      ...plain,
      missions: [
        mission("m1", "Alpha"),
        mission("m2", "Beta"),
        mission("m3", "Old", "2026-12-02T10:00:00.000Z"),
      ],
      missionId: null,
    });
    const group = items.find((item) => item.id === "move-to-mission");
    expect(group?.children?.map((child) => child.label)).toEqual(["Alpha", "Beta"]);
    expect(missionIdOfMenuAction(group!.children![1]!.id)).toBe("m2");
  });

  it("keeps a lone destination as a plain row named after it", () => {
    const items = buildTaskRowContextMenu({ ...plain, missions: [mission("m1", "Alpha")] });
    const row = items.find((item) => item.id === "move-to-mission:m1");
    expect(row?.children).toBeUndefined();
    expect(row?.label).toContain("Alpha");
    expect(row?.separatorBefore).toBe(true);
  });

  it("lets a to-do leave its mission, alone or beside the other destinations", () => {
    const only = buildTaskRowContextMenu({
      ...plain,
      missions: [mission("m1", "Alpha")],
      missionId: TodoMissionId.makeUnsafe("m1"),
    });
    expect(only.find((item) => item.id === "remove-from-mission")?.children).toBeUndefined();
    expect(only.some((item) => item.id === "move-to-mission:m1")).toBe(false);

    const both = buildTaskRowContextMenu({
      ...plain,
      missions: [mission("m1", "Alpha"), mission("m2", "Beta")],
      missionId: TodoMissionId.makeUnsafe("m1"),
    });
    const group = both.find((item) => item.id === "move-to-mission");
    expect(group?.children?.map((child) => child.id)).toEqual([
      "move-to-mission:m2",
      "remove-from-mission",
    ]);
  });

  it("reads no mission from any other action", () => {
    expect(missionIdOfMenuAction("delete")).toBeNull();
    expect(missionIdOfMenuAction("move-to-mission")).toBeNull();
  });
});
