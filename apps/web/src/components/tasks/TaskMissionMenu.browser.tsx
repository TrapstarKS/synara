import {
  TodoMissionId,
  type TodoMission,
  type TodoMissionId as MissionId,
} from "@synara/contracts";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { render } from "vitest-browser-react";
import { userEvent } from "vitest/browser";

import { TaskMissionMenu } from "./TaskPropertyMenus";
import { TaskQuickAdd } from "./TaskQuickAdd";

const CREATED_AT = "2026-12-01T10:00:00.000Z";

function mission(id: string, title: string): TodoMission {
  return {
    id: TodoMissionId.makeUnsafe(id),
    title,
    notes: "",
    projectId: null,
    completedAt: null,
    createdAt: CREATED_AT,
    updatedAt: CREATED_AT,
  };
}

function renderMenu(missionId: MissionId | null, missions: readonly TodoMission[]) {
  const onChange = vi.fn();
  const screen = render(
    <TaskMissionMenu
      missionId={missionId}
      missions={missions}
      onChange={onChange}
      trigger={<button type="button" />}
    >
      Mission
    </TaskMissionMenu>,
  );
  return { screen, onChange };
}

function QuickAddHarness(props: {
  onCreate: () => void;
  onCreateMission: (title: string, options: { onError: () => void }) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  return (
    <TaskQuickAdd
      inputRef={inputRef}
      onCreate={props.onCreate}
      onCreateMission={props.onCreateMission}
    />
  );
}

describe("creating and assigning a mission", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  it("moves a to-do into another mission through the submenu", async () => {
    const { screen, onChange } = renderMenu(null, [mission("m1", "Alpha"), mission("m2", "Beta")]);
    const view = await screen;

    await view.getByRole("button", { name: "Mission" }).click();
    await view.getByRole("menuitem", { name: "Move to mission" }).click();
    await view.getByRole("menuitem", { name: "Beta" }).click();

    expect(onChange).toHaveBeenCalledWith("m2");
  });

  it("keeps a lone destination as a plain row and lets the to-do leave its mission", async () => {
    const { screen, onChange } = renderMenu(TodoMissionId.makeUnsafe("m1"), [
      mission("m1", "Alpha"),
      mission("m2", "Beta"),
    ]);
    const view = await screen;

    await view.getByRole("button", { name: "Mission" }).click();
    await expect.element(view.getByRole("menuitem", { name: "Move to Beta" })).toBeVisible();
    await view.getByRole("menuitem", { name: "Remove from mission" }).click();

    expect(onChange).toHaveBeenCalledWith(null);
  });

  it("adds the typed line as a mission with ⇧↵ or its button", async () => {
    const onCreate = vi.fn();
    const onCreateMission = vi.fn();
    const view = await render(
      <QuickAddHarness onCreate={onCreate} onCreateMission={onCreateMission} />,
    );
    const input = view.getByRole("textbox", { name: "New task" });

    await expect.element(view.getByRole("button", { name: "New mission" })).not.toBeInTheDocument();
    await input.fill("Launch");
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    expect(onCreateMission).toHaveBeenCalledWith("Launch", expect.anything());

    await input.fill("Docs");
    await view.getByRole("button", { name: "New mission" }).click();
    expect(onCreateMission).toHaveBeenLastCalledWith("Docs", expect.anything());
    expect(onCreate).not.toHaveBeenCalled();
  });
});
