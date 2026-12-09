// FILE: hostedBotsLinkPolicy.logic.ts
// Purpose: Pure helpers for the binding dialog's policy part (BOT-111): write grants with a
//          1/7/30-day validity, the doc path list, the thread title template and owner notes.
// Layer: Bots UI logic
// Exports: HostedBotsLinkPolicy, grant/doc-path/template/notes helpers
// Why: the server (ExternalMcpService.upsertBotBinding) is the authority; these checks only give
//      the owner early, format-level feedback and keep the component free of date math.

import type {
  ExternalMcpBotBinding,
  ExternalMcpBotWriteGrant,
  ExternalMcpBotWriteGrants,
} from "@synara/contracts";

export const LINK_POLICY_GRANT_KEYS = [
  "tasks",
  "interrupt",
  "automations",
  "memory",
  "decisions",
  "hubs",
] as const;
export type LinkPolicyGrantKey = (typeof LINK_POLICY_GRANT_KEYS)[number];

export const LINK_POLICY_GRANT_DAYS = [1, 7, 30] as const;
export type LinkPolicyGrantDays = (typeof LINK_POLICY_GRANT_DAYS)[number];
export const LINK_POLICY_DEFAULT_GRANT_DAYS: LinkPolicyGrantDays = 7;

// Same limits as `botBindingEditableFields` in packages/contracts/src/externalMcp.ts.
export const LINK_POLICY_OWNER_NOTES_MAX = 4096;
export const LINK_POLICY_DOC_PATHS_MAX = 20;
export const LINK_POLICY_DOC_PATH_MAX_LENGTH = 240;
export const LINK_POLICY_TITLE_TEMPLATE_MAX_LENGTH = 120;
export const LINK_POLICY_DEFAULT_TITLE_TEMPLATE = "{key}";

/** The fields of a binding this part of the dialog edits. */
export type HostedBotsLinkPolicy = Pick<
  ExternalMcpBotBinding,
  "writeGrants" | "docPaths" | "threadTitleTemplate" | "ownerNotes"
>;

const OFF_GRANT: ExternalMcpBotWriteGrant = { state: "off", expiresAt: null };

export function defaultLinkPolicy(): HostedBotsLinkPolicy {
  return {
    writeGrants: {
      tasks: OFF_GRANT,
      interrupt: OFF_GRANT,
      automations: OFF_GRANT,
      memory: OFF_GRANT,
      decisions: OFF_GRANT,
      hubs: OFF_GRANT,
    },
    docPaths: [],
    threadTitleTemplate: LINK_POLICY_DEFAULT_TITLE_TEMPLATE,
    ownerNotes: "",
  };
}

export function linkPolicyFromBinding(binding: HostedBotsLinkPolicy): HostedBotsLinkPolicy {
  return {
    writeGrants: binding.writeGrants,
    docPaths: [...binding.docPaths],
    threadTitleTemplate: binding.threadTitleTemplate,
    ownerNotes: binding.ownerNotes,
  };
}

export function grantExpiresAt(nowMs: number, days: LinkPolicyGrantDays): string {
  return new Date(nowMs + days * 24 * 60 * 60 * 1000).toISOString();
}

/** Turning a grant on always sets a validity; turning it off clears it. */
export function setLinkPolicyGrant(
  grants: ExternalMcpBotWriteGrants,
  key: LinkPolicyGrantKey,
  next: { state: "off" } | { state: "on"; days: LinkPolicyGrantDays },
  nowMs: number,
): ExternalMcpBotWriteGrants {
  const grant: ExternalMcpBotWriteGrant =
    next.state === "off" ? OFF_GRANT : { state: "on", expiresAt: grantExpiresAt(nowMs, next.days) };
  return { ...grants, [key]: grant };
}

/** A binding's grant for `key`; an optional grant a binding never stored counts as off. */
export function linkPolicyGrant(
  grants: ExternalMcpBotWriteGrants,
  key: LinkPolicyGrantKey,
): ExternalMcpBotWriteGrant {
  return grants[key] ?? OFF_GRANT;
}

/** A grant counts as on only while it has not expired (null expiry = no end date). */
export function isLinkPolicyGrantActive(grant: ExternalMcpBotWriteGrant, nowMs: number): boolean {
  if (grant.state !== "on") return false;
  return grant.expiresAt === null || Date.parse(grant.expiresAt) > nowMs;
}

export type DocPathIssue = "empty" | "tooLong" | "absolute" | "parent";

/** Mirrors `isSafeBindingDocPath` on the server; the server still decides. */
export function docPathIssue(docPath: string): DocPathIssue | null {
  const trimmed = docPath.trim();
  if (trimmed.length === 0) return "empty";
  if (trimmed.length > LINK_POLICY_DOC_PATH_MAX_LENGTH) return "tooLong";
  if (/^([\\/~]|[A-Za-z]:)/.test(trimmed)) return "absolute";
  if (trimmed.split(/[\\/]/).some((segment) => segment === "..")) return "parent";
  return null;
}

export type TitleTemplateIssue = "missingKey" | "tooLong";

export function titleTemplateIssue(template: string): TitleTemplateIssue | null {
  const trimmed = template.trim();
  if (trimmed.length > LINK_POLICY_TITLE_TEMPLATE_MAX_LENGTH) return "tooLong";
  if (!trimmed.includes("{key}")) return "missingKey";
  return null;
}

export function ownerNotesOverLimit(notes: string): boolean {
  return notes.length > LINK_POLICY_OWNER_NOTES_MAX;
}

/** Trims paths and drops blank rows so the saved list matches what the owner sees. */
export function normalizeLinkPolicy(policy: HostedBotsLinkPolicy): HostedBotsLinkPolicy {
  return {
    ...policy,
    docPaths: policy.docPaths.map((path) => path.trim()).filter((path) => path.length > 0),
    threadTitleTemplate: policy.threadTitleTemplate.trim(),
  };
}

/** True when the policy passes the client format checks (the server may still refuse it). */
export function linkPolicyIsValid(policy: HostedBotsLinkPolicy): boolean {
  const normalized = normalizeLinkPolicy(policy);
  return (
    titleTemplateIssue(normalized.threadTitleTemplate) === null &&
    !ownerNotesOverLimit(normalized.ownerNotes) &&
    normalized.docPaths.length <= LINK_POLICY_DOC_PATHS_MAX &&
    normalized.docPaths.every((path) => docPathIssue(path) === null)
  );
}
