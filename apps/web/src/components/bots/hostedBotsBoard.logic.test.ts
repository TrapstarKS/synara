import type { HostedBotsTask, HostedBotsTaskStatus } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  HOSTED_BOTS_SECTION_BY_STATUS,
  buildHostedBotsBoardSections,
  hostedBotsTaskRowActions,
  hostedBotsTaskStatusPresentation,
} from "./hostedBotsBoard.logic";
import { countRowActions } from "./HostedBotsRowActions";

const identity = (key: string) => key;

function task(id: string, status: HostedBotsTaskStatus, updatedAt: string | null = null) {
  return {
    id,
    agentId: null,
    agentName: "Lodi",
    title: `Task ${id}`,
    status,
    url: null,
    createdAt: null,
    updatedAt,
  } satisfies HostedBotsTask;
}

describe("hosted bots board logic", () => {
  it("maps every status to its section", () => {
    expect(HOSTED_BOTS_SECTION_BY_STATUS).toEqual({
      waiting_approval: "needs",
      waiting_input: "needs",
      still_running: "running",
      no_run: "waiting",
      unknown: "waiting",
      done: "done",
      failed: "done",
      canceled: "done",
    });
  });

  it("orders sections, drops empty ones and sorts newest first", () => {
    const sections = buildHostedBotsBoardSections(
      [
        task("a", "done", "2026-12-01T00:00:00Z"),
        task("b", "still_running"),
        task("c", "waiting_input", "2026-12-01T00:00:00Z"),
        task("d", "waiting_approval", "2026-12-02T00:00:00Z"),
        task("e", "failed", "2026-12-03T00:00:00Z"),
      ],
      identity,
    );
    expect(sections.map((section) => [section.key, section.label])).toEqual([
      ["needs", "bots:hostedBoardNeedsYou"],
      ["running", "bots:hostedBoardRunning"],
      ["done", "bots:hostedBoardDone"],
    ]);
    expect(sections[0]!.rows.map((row) => row.id)).toEqual(["d", "c"]);
    expect(sections[2]!.rows.map((row) => row.id)).toEqual(["e", "a"]);
  });

  it("returns no sections without tasks", () => {
    expect(buildHostedBotsBoardSections([], identity)).toEqual([]);
  });

  it("labels and tones statuses", () => {
    expect(hostedBotsTaskStatusPresentation("waiting_approval", identity)).toEqual({
      label: "bots:hostedTaskStatus_waiting_approval",
      tone: "attention",
      live: false,
    });
    expect(hostedBotsTaskStatusPresentation("still_running", identity).live).toBe(true);
    expect(hostedBotsTaskStatusPresentation("failed", identity).tone).toBe("failure");
  });

  it("offers open plus a copy submenu with a link, and only the copy ID without one", () => {
    const linked = { ...task("a", "done"), url: "https://workspace.example/t/a" };
    const withLink = hostedBotsTaskRowActions(linked, identity);
    expect(withLink).toEqual([
      { id: "open", label: "bots:hostedTaskOpenExternal" },
      {
        id: "copy",
        label: "bots:hostedRowCopy",
        children: [
          { id: "copy-link", label: "bots:hostedRowCopyLink" },
          { id: "copy-id", label: "bots:hostedRowCopyTaskId" },
        ],
      },
    ]);
    expect(countRowActions(withLink)).toBe(3);

    const withoutLink = hostedBotsTaskRowActions(task("b", "done"), identity);
    expect(withoutLink).toEqual([{ id: "copy-id", label: "bots:hostedRowCopyTaskIdStandalone" }]);
    expect(countRowActions(withoutLink)).toBe(1);
  });
});
