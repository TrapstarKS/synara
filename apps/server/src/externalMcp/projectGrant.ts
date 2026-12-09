import { ProjectId } from "@synara/contracts";
import { Effect, Schema } from "effect";

import { ToolInputError } from "../agentGateway/toolInput.ts";
import type {
  ExternalMcpServiceShape,
  ExternalMcpVerifiedClient,
} from "./Services/ExternalMcpService.ts";

// One message for "not granted" and "does not exist" so a bot cannot probe
// which project ids exist outside its grant.
const PROJECT_UNAVAILABLE = "Project is not available to this integration.";

/**
 * Resolves an explicit `projectId` from an external bot (which has no thread to
 * derive it from) and checks it against the integration's project grant.
 */
export const resolveExternalProjectId = (
  externalMcp: Pick<ExternalMcpServiceShape, "assertProject">,
  client: ExternalMcpVerifiedClient,
  rawProjectId: unknown,
): Effect.Effect<ProjectId, ToolInputError> =>
  Schema.decodeUnknownEffect(ProjectId)(rawProjectId).pipe(
    Effect.mapError(() => new ToolInputError('Missing or invalid argument "projectId".')),
    Effect.tap((projectId) =>
      externalMcp
        .assertProject(client, projectId)
        .pipe(Effect.mapError(() => new ToolInputError(PROJECT_UNAVAILABLE))),
    ),
  );
