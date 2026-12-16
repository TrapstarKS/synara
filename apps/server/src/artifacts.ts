import { createHash, randomUUID } from "node:crypto";
import {
  ArtifactSource,
  INLINE_VISUAL_ACTIVITY_KIND,
  InlineVisualActivityPayload,
  type OrchestrationThreadActivity,
  type ArtifactRequest,
  type ArtifactResult,
  type ServerArtifactAccess,
  WsRpcError,
} from "@synara/contracts";
import { Schema } from "effect";
import type { AccountSession } from "./accountSession";
import { isLocalDesktopBuild } from "./betaFeatureGate";
import { readInlineVisual } from "./inlineVisualStore";
import { currentAccountIdentity, currentProEntitlement } from "./proEntitlementRegistry";

export const ARTIFACT_PRO_MESSAGE = "Synara Artifacts requires Synara Alto.";

export function artifactOwner() {
  const identity = currentAccountIdentity();
  if (!identity) return null;
  const { apiIssuer, userId, organizationId } = identity;
  return createHash("sha256")
    .update(JSON.stringify([apiIssuer, userId, organizationId]))
    .digest("hex");
}

const isVisualActivityPayload = Schema.is(InlineVisualActivityPayload);

export function artifactOwnerScope(owner: string): string {
  return createHash("sha256").update(`artifact-activity:${owner}`).digest("hex");
}

export function ownedArtifactActivity(activity: OrchestrationThreadActivity, ownerScope: string) {
  const { payload } = activity;
  return activity.kind === INLINE_VISUAL_ACTIVITY_KIND &&
    isVisualActivityPayload(payload) &&
    payload.format === "artifact" &&
    payload.artifactOwnerScope === ownerScope
    ? payload
    : undefined;
}

// Local drafts live in the current profile's attachments directory, separate from
// every account namespace. This owner never identifies a device or cloud session.
const LOCAL_DRAFT_OWNER = createHash("sha256").update("synara:local-artifact-drafts").digest("hex");
let lastScope: { owner: string | null; access: ServerArtifactAccess } | undefined;
function currentArtifactScope() {
  const accountOwner = artifactOwner();
  const local = isLocalDesktopBuild();
  const owner = accountOwner ?? (local ? LOCAL_DRAFT_OWNER : null);
  const access = accountOwner && currentProEntitlement().pro ? "granted" : "locked";
  const canEdit = local || access === "granted";
  if (
    !lastScope ||
    lastScope.owner !== owner ||
    lastScope.access.access !== access ||
    lastScope.access.canEdit !== canEdit
  ) {
    lastScope = {
      owner,
      access: {
        access,
        canEdit,
        signedIn: !!accountOwner,
        scope: randomUUID(),
        ...(owner ? { ownerScope: artifactOwnerScope(owner) } : {}),
      },
    };
  }
  return lastScope;
}

export function artifactAccess(): ServerArtifactAccess {
  return currentArtifactScope().access;
}

type ArtifactPermission = "edit" | "export" | "publish";

export function requireArtifactOwner(
  expected?: string,
  permission: ArtifactPermission = "edit",
): string {
  const { owner, access } = currentArtifactScope();
  if (
    !owner ||
    (expected && owner !== expected) ||
    (permission === "edit" && !access.canEdit) ||
    (permission === "publish" && access.access !== "granted")
  ) {
    throw new WsRpcError({ message: ARTIFACT_PRO_MESSAGE, code: "PRO_REQUIRED", retryable: false });
  }
  return owner;
}

export async function readArtifact(
  attachmentsDir: string,
  threadId: string,
  artifactId: string,
  revision: string,
  owner: string,
  expectedSha256: string,
  permission: ArtifactPermission = "edit",
) {
  const stored = await readInlineVisual({
    attachmentsDir,
    threadId,
    visualId: revision,
    artifactOwner: owner,
  });
  requireArtifactOwner(owner, permission);
  if (!stored || createHash("sha256").update(stored).digest("hex") !== expectedSha256)
    throw new Error("Artifact revision unavailable.");
  const draft: unknown = JSON.parse(stored);
  if (!Schema.is(ArtifactSource)(draft) || draft.artifactId !== artifactId)
    throw new Error("Invalid artifact revision.");
  return draft;
}

export async function handleArtifactRequest(
  input: ArtifactRequest,
  attachmentsDir: string,
  account: Pick<AccountSession, "artifactShare">,
  activities: () => Promise<readonly OrchestrationThreadActivity[]>,
): Promise<ArtifactResult> {
  const identity = currentAccountIdentity();
  const { artifactId, action } = input;
  if (action === "status" || action === "revoke") {
    if (!identity) throw new WsRpcError({ message: ARTIFACT_PRO_MESSAGE, code: "PRO_REQUIRED" });
    return account.artifactShare({ action, artifactId }, identity);
  }
  if (action === "convert") throw new Error("Conversion requires a local website.");
  const permission = action === "preview" ? "edit" : action;
  const owner = requireArtifactOwner(undefined, permission);
  const ownerScope = artifactOwnerScope(owner);
  const recorded = (await activities())
    .map((activity) => ownedArtifactActivity(activity, ownerScope))
    .find(
      (activity) => activity?.artifactId === artifactId && activity.visualId === input.revision,
    );
  if (!recorded) throw new Error("Artifact revision unavailable.");
  const draft = await readArtifact(
    attachmentsDir,
    input.threadId,
    artifactId,
    input.revision,
    owner,
    recorded.sha256,
    permission,
  );
  const { renderArtifact } = await import("./artifactRenderer");
  const html = await renderArtifact(draft);
  requireArtifactOwner(owner, permission);
  if (action === "preview" || action === "export") return { html, title: draft.title };
  if (!identity) throw new WsRpcError({ message: ARTIFACT_PRO_MESSAGE, code: "PRO_REQUIRED" });
  if (action !== "publish" || input.expectedPublicationUrl === undefined)
    throw new Error("Missing publication state.");
  return account.artifactShare(
    {
      action,
      artifactId,
      snapshot: {
        html,
        title: draft.title,
        revision: input.revision,
        expectedPublicationUrl: input.expectedPublicationUrl,
      },
    },
    identity,
  );
}
