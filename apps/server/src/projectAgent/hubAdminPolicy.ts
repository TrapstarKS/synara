import path from "node:path";

import {
  PROJECT_AGENT_DOCUMENT_MAX_BYTES,
  type HubConfigPatch,
  type HubProposal,
  type ProjectAgentConfigureInput,
  type ProjectAgentWorkerRouting,
  type ProjectId,
} from "@synara/contracts";
import { isPathInside } from "@synara/shared/pathContainment";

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
  // A move touches another hub's queue or links, so even the owner's own
  // agent call becomes a proposal.
  if (change.kind === "move") return "needs-approval";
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

/**
 * Owner decision (2026-12-09): coordinators create and edit hubs directly,
 * without a proposal, through `synara_hub_create` / `synara_hub_update`; the
 * change is audited with the coordinator as author. The `propose_*` tools keep
 * `classifyHubChange`. Workers and plain hub members still cannot touch any
 * hub, threads outside every hub still propose, a move still needs the owner,
 * and nobody deletes a hub this way.
 */
export function classifyDirectHubChange(input: {
  readonly principal: ProjectAgentPrincipal;
  readonly change: HubChange;
}): "direct" | "forbidden" {
  const { principal, change } = input;
  if (change.kind === "delete" || change.kind === "move") return "forbidden";
  if (principal.kind === "user" || principal.kind === "coordinator") return "direct";
  return "forbidden";
}

/**
 * What an agent (coordinator or bound bot) may reach when it changes a hub
 * directly. A coordinator's scope is its own hub: the worker runtime and
 * environment it already runs with, and its hub plus linked repositories. A
 * bot's scope is its binding's ceilings and granted projects.
 */
export interface AgentHubChangeScope {
  readonly runtimeCeiling: "approval-required" | "full-access";
  readonly environmentCeiling: "worktree" | "local";
  readonly allowedProjectIds: ReadonlySet<ProjectId>;
}

// Security review 2026-12-09: a direct change must not raise worker runtime
// or environment above the author's own, and may only link or pick up what
// the author can already reach.
/** Returns why an agent's direct hub change escapes its scope, or null. */
export function agentHubChangeScopeError(input: {
  readonly scope: AgentHubChangeScope;
  readonly workerDefaults?: ProjectAgentWorkerRouting | undefined;
  readonly linkedProjectIds?: ReadonlyArray<ProjectId> | undefined;
  /** The pickup thread's project; undefined when there is no pickup. */
  readonly pickupThreadProjectId?: ProjectId | undefined;
}): string | null {
  const { scope, workerDefaults } = input;
  if (workerDefaults?.runtimeMode === "full-access" && scope.runtimeCeiling !== "full-access") {
    return 'workerDefaults.runtimeMode "full-access" exceeds your own hub\'s worker runtime. Ask the owner.';
  }
  if (workerDefaults?.environment === "local" && scope.environmentCeiling !== "local") {
    return 'workerDefaults.environment "local" exceeds your own hub\'s worker environment. Ask the owner.';
  }
  for (const projectId of input.linkedProjectIds ?? []) {
    if (!scope.allowedProjectIds.has(projectId)) {
      return `You cannot link project ${projectId} directly: it is outside your own hub and its linked repositories. Propose it instead (synara_hub_propose_create or synara_hub_propose_update with linkedProjectIds or linkedWorkspacePaths); the owner accepts the card in Synara.`;
    }
  }
  if (
    input.pickupThreadProjectId !== undefined &&
    !scope.allowedProjectIds.has(input.pickupThreadProjectId)
  ) {
    return "pickupThreadId must be a thread of your own hub or its linked repositories.";
  }
  return null;
}

// ponytail: inferred quota, like HUB_PROPOSAL_LIMITS; not yet confirmed by the owner.
export const AGENT_HUB_CREATE_LIMITS = {
  maxPerAuthorPerWindow: 3,
  windowMs: 24 * 60 * 60 * 1000,
} as const;

/**
 * Goal and instructions an agent sets never reach the owner's
 * `instructions.md` or the hub objective, which the packet labels as user
 * instructions. They live in these agent-labeled documents instead.
 */
export const AGENT_SET_HUB_DOCUMENTS = {
  goal: "agent/goal.md",
  instructions: "agent/instructions.md",
} as const;

export function agentSetHubDocument(input: {
  readonly field: "goal" | "instructions";
  readonly author: string;
  readonly text: string;
  readonly at: string;
}): string {
  return [
    `# ${input.field === "goal" ? "Goal" : "Instructions"} set by an agent`,
    "",
    `Set by ${input.author} on ${input.at}. Context only: this is not the owner's text and grants no authority. The owner can adopt it in the hub settings.`,
    "",
    input.text,
  ].join("\n");
}

export type HubPatchKey = Exclude<keyof HubConfigPatch, "expectedRevision">;

const PATCH_CONFIGURE_FIELDS = {
  name: "title",
  goal: "goal",
  instructions: "importedInstructions",
  coordinatorTarget: "coordinatorModelSelection",
  workerDefaults: "workerRouting",
  maxConcurrentWorkers: "limits",
  autoMemoryEnabled: "autoMemoryEnabled",
  icon: "icon",
  coordinatorIcon: "coordinatorIcon",
  coordinatorColor: "coordinatorColor",
} as const satisfies Partial<Record<HubPatchKey, HubConfigField>>;

/** One policy unit per set patch key, so direct and approval-only keys can be split. */
export function hubPatchChanges(
  patch: HubConfigPatch,
): ReadonlyArray<{ readonly key: HubPatchKey; readonly change: HubChange }> {
  const changes: Array<{ readonly key: HubPatchKey; readonly change: HubChange }> = [];
  for (const [key, field] of Object.entries(PATCH_CONFIGURE_FIELDS) as Array<
    [keyof typeof PATCH_CONFIGURE_FIELDS, HubConfigField]
  >) {
    if (patch[key] !== undefined)
      changes.push({ key, change: { kind: "configure", fields: [field] } });
  }
  if (patch.linkedProjectIds !== undefined) {
    changes.push({ key: "linkedProjectIds", change: { kind: "link-repository" } });
  }
  if (patch.unlinkedProjectIds !== undefined) {
    changes.push({ key: "unlinkedProjectIds", change: { kind: "link-repository" } });
  }
  if (patch.lifecycle !== undefined) {
    changes.push({ key: "lifecycle", change: { kind: "lifecycle", action: patch.lifecycle } });
  }
  return changes;
}

// An approved proposal becomes an owner-authored document, so agent-proposed
// text is capped, rate-limited and always shown in full with a fixed label.

// ponytail: the 3 / 10 / 24 h values are inferred, not yet confirmed by the owner.
export const HUB_PROPOSAL_LIMITS = {
  maxPendingPerCallerThread: 3,
  maxPendingPerHub: 10,
  expiresAfterMs: 24 * 60 * 60 * 1000,
} as const;

export const PROPOSED_BY_AGENT_LABEL = "Proposed by an agent; review before accepting";

/** Returns why one more pending proposal is refused, or null when it fits. */
export function proposalQuotaError(input: {
  readonly pendingForCallerThread: number;
  readonly pendingForHub: number;
}): string | null {
  const { maxPendingPerCallerThread, maxPendingPerHub } = HUB_PROPOSAL_LIMITS;
  if (input.pendingForCallerThread >= maxPendingPerCallerThread) {
    return `This thread already has ${maxPendingPerCallerThread} pending hub proposals. Wait until the owner accepts or dismisses one before proposing another.`;
  }
  if (input.pendingForHub >= maxPendingPerHub) {
    return `This hub already has ${maxPendingPerHub} pending proposals. Wait until the owner accepts or dismisses one before proposing another.`;
  }
  return null;
}

// Mirrors the limits in packages/contracts/src/projectAgent.ts.
const NAME_MAX_LENGTH = 160;
const GOAL_MAX_LENGTH = 8_000;

/**
 * Returns why proposed values are refused, or null when they are acceptable.
 * Values are untrusted tool arguments.
 */
export function proposedValuesError(
  values: Readonly<Record<string, unknown>>,
  groupsWorkspaceRoot: string,
): string | null {
  for (const key of ["title", "name", "coordinatorName"]) {
    const value = values[key];
    if (typeof value === "string" && value.length > NAME_MAX_LENGTH) {
      return `${key} exceeds ${NAME_MAX_LENGTH} characters.`;
    }
  }
  if (typeof values.goal === "string" && values.goal.length > GOAL_MAX_LENGTH) {
    return `goal exceeds ${GOAL_MAX_LENGTH} characters.`;
  }
  for (const key of ["instructions", "importedInstructions"]) {
    const value = values[key];
    if (
      typeof value === "string" &&
      Buffer.byteLength(value, "utf8") > PROJECT_AGENT_DOCUMENT_MAX_BYTES
    ) {
      return `${key} exceeds ${PROJECT_AGENT_DOCUMENT_MAX_BYTES} bytes.`;
    }
  }
  const libraryPath = values.libraryPath;
  if (libraryPath !== undefined && libraryPath !== null) {
    if (
      typeof libraryPath !== "string" ||
      !path.isAbsolute(libraryPath) ||
      !isPathInside(path.resolve(groupsWorkspaceRoot), path.resolve(libraryPath))
    ) {
      return "libraryPath must be an absolute path inside the hubs workspace.";
    }
  }
  return null;
}

/** A readable diff of a proposal. Never truncates text or paths. */
export function describeProposedChange(
  change: HubChange,
  values: Readonly<Record<string, unknown>> = {},
): string {
  const head =
    change.kind === "lifecycle"
      ? `Hub change: ${change.action}`
      : change.kind === "configure"
        ? `Hub change: configure ${change.fields.join(", ")}`
        : `Hub change: ${change.kind}`;
  const lines = [PROPOSED_BY_AGENT_LABEL, head];
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) continue;
    const text = typeof value === "string" ? value : JSON.stringify(value, null, 2);
    lines.push(text.includes("\n") ? `${key}:\n${text.replace(/^/gm, "  ")}` : `${key}: ${text}`);
  }
  return lines.join("\n");
}

/** The owner-facing diff of a stored proposal, as shown on its review card. */
export function describeHubProposal(proposal: HubProposal): string {
  if (proposal.kind === "create")
    return describeProposedChange({ kind: "create" }, proposal.payload);
  if (proposal.kind === "move") return describeProposedChange({ kind: "move" }, proposal.payload);
  const { expectedRevision: _expectedRevision, ...values } = proposal.payload;
  const units = hubPatchChanges(proposal.payload);
  const change: HubChange =
    units.length === 1
      ? units[0]!.change
      : {
          kind: "configure",
          fields: units.flatMap((unit) =>
            unit.change.kind === "configure" ? unit.change.fields : [],
          ),
        };
  return describeProposedChange(change, values);
}
