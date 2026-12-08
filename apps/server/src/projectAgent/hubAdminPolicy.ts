import type { ProjectAgentConfigureInput, ProjectId } from "@synara/contracts";

import {
  canConfigureProject,
  isCoordinatorPrincipal,
  type ProjectAgentPrincipal,
} from "./principal";

// Synara gateway tools are auto-approved for coordinators, so the human
// approval for hub administration has to come from Synara itself. Tool
// arguments are untrusted: this only decides who may apply which change.

/** A changed hub setting: any `configure` field, plus the hub title. */
export type HubConfigField =
  | Exclude<keyof ProjectAgentConfigureInput, "requestId" | "projectId" | "expectedRevision">
  | "title";

export type HubChange =
  | { readonly kind: "create" }
  | { readonly kind: "configure"; readonly fields: readonly HubConfigField[] }
  | { readonly kind: "lifecycle"; readonly action: "pause" | "resume" | "archive" | "unarchive" }
  | { readonly kind: "link-repository" }
  | { readonly kind: "move" }
  | { readonly kind: "delete" };

export type HubChangeDecision = "direct" | "needs-approval" | "forbidden";

// D-35 / D-HMCP-2: only name, icon and color apply without approval.
const COSMETIC_FIELDS: ReadonlySet<HubConfigField> = new Set([
  "title",
  "icon",
  "coordinatorIcon",
  "coordinatorColor",
]);

export function classifyHubChange(input: {
  readonly principal: ProjectAgentPrincipal;
  /** Null when the change creates a hub. */
  readonly targetProjectId: ProjectId | null;
  readonly change: HubChange;
  readonly remoteCaller: boolean;
}): HubChangeDecision {
  const { principal, targetProjectId, change, remoteCaller } = input;
  if (principal.kind === "worker" || principal.kind === "group-member") return "forbidden";
  if (change.kind === "delete") return "forbidden";
  if (remoteCaller) return "needs-approval";
  if (canConfigureProject(principal)) return "direct";
  if (
    change.kind === "configure" &&
    change.fields.length > 0 &&
    change.fields.every((field) => COSMETIC_FIELDS.has(field)) &&
    targetProjectId !== null &&
    isCoordinatorPrincipal(principal, targetProjectId)
  ) {
    return "direct";
  }
  return "needs-approval";
}
