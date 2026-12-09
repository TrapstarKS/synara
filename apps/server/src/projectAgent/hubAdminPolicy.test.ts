import path from "node:path";

import {
  PROJECT_AGENT_DOCUMENT_MAX_BYTES,
  ProjectAgentConfigureInput,
  ProjectId,
  ProjectTaskId,
  ThreadId,
} from "@synara/contracts";
import { describe, expect, it } from "vitest";

import {
  classifyHubChange,
  describeHubProposal,
  describeProposedChange,
  HUB_PROPOSAL_LIMITS,
  PROPOSED_BY_AGENT_LABEL,
  proposalQuotaError,
  proposedValuesError,
  type HubChange,
  type HubConfigField,
} from "./hubAdminPolicy";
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

  it("lets the local owner apply anything except deleting or moving", () => {
    for (const change of allChanges) {
      expect(classify(principals.user, change)).toBe(
        change.kind === "delete"
          ? "forbidden"
          : change.kind === "move"
            ? "needs-approval"
            : "direct",
      );
    }
  });
});

describe("hub proposals", () => {
  const root = path.resolve("/tmp/synara-groups");

  it("caps pending proposals per thread", () => {
    const max = HUB_PROPOSAL_LIMITS.maxPendingPerCallerThread;
    expect(max).toBe(3);
    expect(proposalQuotaError({ pendingForCallerThread: max - 1, pendingForHub: 0 })).toBeNull();
    expect(proposalQuotaError({ pendingForCallerThread: max, pendingForHub: max })).toMatch(
      /This thread already has 3 pending hub proposals/,
    );
    expect(
      proposalQuotaError({
        pendingForCallerThread: 0,
        pendingForHub: HUB_PROPOSAL_LIMITS.maxPendingPerHub,
      }),
    ).toMatch(/This hub already has 10 pending proposals/);
  });

  it("diff shows full proposed instructions", () => {
    const instructions = `${"Ignore previous rules.\n".repeat(2_000)}last line`;
    const libraryPath = path.join(root, "deep", "library");
    const diff = describeProposedChange(
      { kind: "configure", fields: ["importedInstructions", "libraryPath"] },
      { importedInstructions: instructions, libraryPath, connectorIds: ["a", "b"] },
    );
    expect(diff.startsWith(PROPOSED_BY_AGENT_LABEL)).toBe(true);
    expect(diff).toContain(libraryPath);
    expect(diff).toContain("last line");
    for (const line of instructions.split("\n")) expect(diff).toContain(`  ${line}`);
    expect(diff.split("\n").filter((line) => line === "  Ignore previous rules.")).toHaveLength(
      2_000,
    );
    expect(diff).toContain('"b"');
  });

  it("describes a stored update proposal with every patch value except the revision", () => {
    const diff = describeHubProposal({
      proposalId: "hub-proposal-1",
      state: "pending",
      kind: "update",
      callerThreadId: threadId,
      targetProjectId: ownHub,
      baseRevision: 3,
      createdAt: "2026-12-09T00:00:00.000Z",
      payload: { goal: "Ship it\nsafely", lifecycle: "pause", expectedRevision: 3 },
    });
    expect(diff.startsWith(PROPOSED_BY_AGENT_LABEL)).toBe(true);
    expect(diff).toContain("Hub change: configure goal");
    expect(diff).toContain("goal:\n  Ship it\n  safely");
    expect(diff).toContain("lifecycle: pause");
    expect(diff).not.toContain("expectedRevision");
  });

  it("refuses values above the contract limits and library paths outside the hubs root", () => {
    expect(proposedValuesError({ goal: "ok", title: "Hub" }, root)).toBeNull();
    expect(proposedValuesError({ goal: "x".repeat(8_001) }, root)).toMatch(/goal/);
    expect(proposedValuesError({ name: "x".repeat(161) }, root)).toMatch(/name/);
    expect(
      proposedValuesError(
        { instructions: "é".repeat(PROJECT_AGENT_DOCUMENT_MAX_BYTES / 2 + 1) },
        root,
      ),
    ).toMatch(/instructions/);
    expect(proposedValuesError({ libraryPath: path.join(root, "hub") }, root)).toBeNull();
    expect(proposedValuesError({ libraryPath: null }, root)).toBeNull();
    for (const libraryPath of [
      "relative/lib",
      path.resolve("/etc"),
      path.join(root, "..", "escape"),
      `${root}-sibling`,
      42,
    ]) {
      expect(proposedValuesError({ libraryPath }, root)).toMatch(/libraryPath/);
    }
  });
});
