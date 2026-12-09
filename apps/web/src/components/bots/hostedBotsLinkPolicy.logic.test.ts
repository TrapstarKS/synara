import { describe, expect, it } from "vitest";

import {
  LINK_POLICY_OWNER_NOTES_MAX,
  defaultLinkPolicy,
  docPathIssue,
  grantExpiresAt,
  isLinkPolicyGrantActive,
  linkPolicyIsValid,
  normalizeLinkPolicy,
  ownerNotesOverLimit,
  setLinkPolicyGrant,
  titleTemplateIssue,
} from "./hostedBotsLinkPolicy.logic";

const NOW = Date.parse("2026-12-09T12:00:00.000Z");

describe("hostedBotsLinkPolicy grants", () => {
  it("turns a grant on with a 1, 7 or 30 day validity", () => {
    const grants = defaultLinkPolicy().writeGrants;
    expect(setLinkPolicyGrant(grants, "tasks", { state: "on", days: 1 }, NOW).tasks).toEqual({
      state: "on",
      expiresAt: "2026-12-10T12:00:00.000Z",
    });
    expect(grantExpiresAt(NOW, 7)).toBe("2026-12-16T12:00:00.000Z");
    expect(grantExpiresAt(NOW, 30)).toBe("2027-01-08T12:00:00.000Z");
  });

  it("clears the expiry when a grant is turned off and leaves other grants alone", () => {
    const on = setLinkPolicyGrant(
      defaultLinkPolicy().writeGrants,
      "memory",
      { state: "on", days: 7 },
      NOW,
    );
    const off = setLinkPolicyGrant(on, "memory", { state: "off" }, NOW);
    expect(off.memory).toEqual({ state: "off", expiresAt: null });
    expect(off.tasks).toBe(on.tasks);
  });

  it("treats an expired grant as off", () => {
    expect(
      isLinkPolicyGrantActive({ state: "on", expiresAt: "2026-12-09T11:59:59.000Z" }, NOW),
    ).toBe(false);
    expect(isLinkPolicyGrantActive({ state: "on", expiresAt: null }, NOW)).toBe(true);
    expect(isLinkPolicyGrantActive({ state: "off", expiresAt: null }, NOW)).toBe(false);
  });
});

describe("hostedBotsLinkPolicy format checks", () => {
  it("flags doc paths the server refuses", () => {
    expect(docPathIssue("AGENTS.md")).toBeNull();
    expect(docPathIssue("docs/release.md")).toBeNull();
    expect(docPathIssue("../secrets.md")).toBe("parent");
    expect(docPathIssue("docs/../../x")).toBe("parent");
    expect(docPathIssue("docs\\..\\x")).toBe("parent");
    expect(docPathIssue("/etc/passwd")).toBe("absolute");
    expect(docPathIssue("~/notes.md")).toBe("absolute");
    expect(docPathIssue("C:/x.md")).toBe("absolute");
    expect(docPathIssue("  ")).toBe("empty");
    expect(docPathIssue("a".repeat(241))).toBe("tooLong");
  });

  it("requires {key} in the thread title template", () => {
    expect(titleTemplateIssue("Brainrot {key}")).toBeNull();
    expect(titleTemplateIssue("Brainrot")).toBe("missingKey");
    expect(titleTemplateIssue(`{key}${"x".repeat(120)}`)).toBe("tooLong");
  });

  it("caps owner notes at 4096 characters", () => {
    expect(ownerNotesOverLimit("x".repeat(LINK_POLICY_OWNER_NOTES_MAX))).toBe(false);
    expect(ownerNotesOverLimit("x".repeat(LINK_POLICY_OWNER_NOTES_MAX + 1))).toBe(true);
  });

  it("drops blank doc rows and validates the whole policy", () => {
    const policy = { ...defaultLinkPolicy(), docPaths: [" AGENTS.md ", "", "  "] };
    expect(normalizeLinkPolicy(policy).docPaths).toEqual(["AGENTS.md"]);
    expect(linkPolicyIsValid(policy)).toBe(true);
    expect(linkPolicyIsValid({ ...policy, docPaths: ["../x"] })).toBe(false);
    expect(linkPolicyIsValid({ ...policy, threadTitleTemplate: "no key" })).toBe(false);
  });
});
