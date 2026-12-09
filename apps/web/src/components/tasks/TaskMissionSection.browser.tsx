import { TodoId, TodoMissionId, type Todo, type TodoMission } from "@synara/contracts";
import { useState } from "react";
import { afterEach, describe, expect, it } from "vitest";
import { render } from "vitest-browser-react";

import { TaskMissionSection } from "./TaskMissionSection";
import { buildTaskSections, type TaskRowModel } from "./tasks.logic";

const CREATED_AT = "2026-12-01T10:00:00.000Z";

const mission: TodoMission = {
  id: TodoMissionId.makeUnsafe("mission-1"),
  title: "Ship missions",
  notes: "",
  projectId: null,
  completedAt: null,
  createdAt: CREATED_AT,
  updatedAt: CREATED_AT,
};

function makeTodo(id: string, completedAt: string | null): Todo {
  return {
    id: TodoId.makeUnsafe(id),
    title: `Task ${id}`,
    notes: "",
    priority: "none",
    projectId: null,
    dueDate: null,
    threadId: null,
    delegationBaseTurnId: null,
    linkedAt: null,
    missionId: mission.id,
    result: null,
    completedAt,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

function makeRow(id: string, done: boolean): TaskRowModel {
  return {
    todo: makeTodo(id, done ? "2026-12-02T10:00:00.000Z" : null),
    thread: null,
    status: {
      kind: done ? "done" : "todo",
      label: done ? "Done" : "To do",
      detail: null,
      workStartedAt: null,
      chatMissing: false,
    },
  };
}

function Harness() {
  const [open, setOpen] = useState(true);
  const { missionSections } = buildTaskSections(
    [makeRow("a", true), makeRow("b", true), makeRow("c", false)],
    undefined,
    [mission],
  );
  const section = missionSections[0]!;
  return (
    <TaskMissionSection
      section={section}
      open={open}
      onToggle={() => setOpen((current) => !current)}
      renderRow={(row) => (
        <div key={row.todo.id} role="listitem">
          {row.todo.title}
        </div>
      )}
    />
  );
}

describe("TaskMissionSection", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("shows the mission with its counted progress and its to-dos", async () => {
    const screen = await render(<Harness />);

    const toggle = screen.getByRole("button", { name: /Ship missions/ });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    const progress = document.querySelector('[data-slot="mission-progress"]');
    expect(progress?.textContent).toBe("2/3");
    await expect.element(screen.getByText("Task a")).toBeVisible();
    await expect.element(screen.getByText("Task c")).toBeVisible();
  });

  it("folds and unfolds its to-dos from the header", async () => {
    const screen = await render(<Harness />);
    const toggle = screen.getByRole("button", { name: /Ship missions/ });

    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    const region = document.getElementById(`task-mission-${mission.id}`);
    // The folded rows stay mounted (so a reopen animates) but leave the accessibility tree.
    expect(region?.closest("[inert]")).not.toBeNull();

    await toggle.click();
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
    expect(region?.closest("[inert]")).toBeNull();
  });

  it("keeps its fold on the shared motion, which drops transitions under reduced motion", async () => {
    await render(<Harness />);
    const region = document.getElementById(`task-mission-${mission.id}`);
    const shell = region?.closest("[class*='grid-rows-']");
    expect(shell?.className).toContain("motion-reduce:transition-none");
  });
});
