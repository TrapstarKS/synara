import { ProjectAgentConfigureInput, ProjectId, ProjectTaskId, ThreadId } from "@synara/contracts";
import { describe, expect, it } from "vitest";

import { classifyHubChange, type HubChange, type HubConfigField } from "./hubAdminPolicy";
import type { ProjectAgentPrincipal } from "./principal";

const ownHub = ProjectId.makeUnsafe("hub-own");
const otherHub = ProjectId.makeUnsafe("hub-other");
const threadId = ThreadId.makeUnsafe("thread-1");

const principals = {
  user: { kind: "user" },
  coordinator: { kind: "coordinator", threadId, projectId: ownHub },
  worker: {
    kind: "worker",
    threadId,
    projectId: ownHub,
    taskId: ProjectTaskId.makeUnsafe("task-1"),
  },
  groupMember: { kind: "group-member", threadId, projectId: ownHub },
  unmanaged: { kind: "unmanaged", threadId, projectId: ownHub },
} satisfies Record<string, ProjectAgentPrincipal>;

const nonFieldKeys = new Set(["requestId", "projectId", "expectedRevision"]);
const allFields = [
  ...Object.keys(ProjectAgentConfigureInput.fields).filter((key) => !nonFieldKeys.has(key)),
  "title",
] as HubConfigField[];
const cosmeticFields = new Set<HubConfigField>([
  "title",
  "icon",
  "coordinatorIcon",
  "coordinatorColor",
]);

const nonConfigChanges: HubChange[] = [
  { kind: "create" },
  { kind: "lifecycle", action: "pause" },
  { kind: "lifecycle", action: "resume" },
  { kind: "lifecycle", action: "archive" },
  { kind: "lifecycle", action: "unarchive" },
  { kind: "link-repository" },
  { kind: "move" },
  { kind: "delete" },
];
const allChanges: HubChange[] = [
  ...nonConfigChanges,
  ...allFields.map((field): HubChange => ({ kind: "configure", fields: [field] })),
];

const classify = (
  principal: ProjectAgentPrincipal,
  change: HubChange,
  targetProjectId: ProjectId | null = ownHub,
  remoteCaller = false,
) => classifyHubChange({ principal, targetProjectId, change, remoteCaller });

describe("classifyHubChange", () => {
  it("a worker cannot change any hub setting", () => {
    for (const principal of [principals.worker, principals.groupMember]) {
      for (const change of allChanges) {
        for (const target of [ownHub, otherHub, null]) {
          expect(classify(principal, change, target)).toBe("forbidden");
        }
      }
    }
  });

  it("full-access always needs approval", () => {
    // Worker routing carries the full-access runtime mode; it is never cosmetic.
    const change: HubChange = { kind: "configure", fields: ["workerRouting"] };
    for (const principal of [principals.coordinator, principals.unmanaged]) {
      for (const remote of [false, true]) {
        expect(classify(principal, change, ownHub, remote)).toBe("needs-approval");
      }
    }
    expect(classify(principals.user, change, ownHub, true)).toBe("needs-approval");
  });

  it("only cosmetic fields apply directly on the coordinator's own hub", () => {
    for (const field of allFields) {
      const change: HubChange = { kind: "configure", fields: [field] };
      expect(classify(principals.coordinator, change)).toBe(
        cosmeticFields.has(field) ? "direct" : "needs-approval",
      );
      expect(classify(principals.coordinator, change, otherHub)).toBe("needs-approval");
      expect(classify(principals.unmanaged, change)).toBe("needs-approval");
    }
    expect(
      classify(principals.coordinator, { kind: "configure", fields: ["icon", "connectorIds"] }),
    ).toBe("needs-approval");
    expect(classify(principals.coordinator, { kind: "configure", fields: [] })).toBe(
      "needs-approval",
    );
    for (const change of nonConfigChanges) {
      const expected = change.kind === "delete" ? "forbidden" : "needs-approval";
      for (const principal of [principals.coordinator, principals.unmanaged]) {
        expect(classify(principal, change)).toBe(expected);
        expect(classify(principal, change, null)).toBe(expected);
      }
    }
  });

  it("remote callers never apply directly", () => {
    for (const principal of Object.values(principals)) {
      for (const change of allChanges) {
        for (const target of [ownHub, otherHub, null]) {
          expect(classify(principal, change, target, true)).not.toBe("direct");
        }
      }
    }
  });

  it("lets the local owner apply anything except deleting a hub", () => {
    for (const change of allChanges) {
      expect(classify(principals.user, change)).toBe(
        change.kind === "delete" ? "forbidden" : "direct",
      );
    }
  });
});
