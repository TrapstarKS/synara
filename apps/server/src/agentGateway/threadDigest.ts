/**
 * Bounded, path-free digest of one thread for external (bot) integrations.
 *
 * Unlike `summarizeThreadDetail`, the digest never carries the worktree path,
 * branch, env mode, PRs, provider or model, and every free-text field is
 * redacted and capped. The result is marked `untrusted`: its text is thread
 * data for the caller, never instructions.
 *
 * @module agentGateway/threadDigest
 */
import { homedir } from "node:os";
import {
  EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS,
  EXTERNAL_DIGEST_MAX_LAST_ERROR_CHARS,
  EXTERNAL_DIGEST_MAX_ORIGINAL_REQUEST_CHARS,
  EXTERNAL_DIGEST_MAX_OWNER_INTERVENTION_CHARS,
  EXTERNAL_DIGEST_MAX_OWNER_INTERVENTIONS,
  EXTERNAL_DIGEST_MAX_PENDING_OPTIONS,
  EXTERNAL_DIGEST_MAX_PENDING_QUESTION_CHARS,
  EXTERNAL_DIGEST_MAX_TITLE_CHARS,
  EXTERNAL_DIGEST_MAX_TURNS,
  type ExternalThreadDigestOwnerIntervention,
  type ExternalThreadDigestPendingQuestion,
  type ExternalThreadDigestResult,
  type ExternalThreadDigestTurn,
  type OrchestrationMessage,
  type OrchestrationThread,
} from "@synara/contracts";
import { redactDiagnosticText } from "@synara/shared/diagnosticsRedaction";
import { isProviderApiErrorText } from "@synara/shared/providerApiErrorText";
import { deriveAgentThreadStatus } from "./threadSummary";

const safeText = (text: string, maxLength: number, homeDir: string) =>
  redactDiagnosticText(text.replace(/\s+/g, " ").trim(), { homeDir, maxLength });

// Integration and gateway dispatches carry deterministic ids derived from their
// operation (external_mcp_operations / gateway receipts): `external:<digest>:message`
// from synara_send_message, `agent:<digest>:message` from task creation.
// Shared with the push `owner-intervened` derivation (BOT-108).
export const isOwnerMessage = (
  message: Pick<OrchestrationMessage, "id" | "role" | "text" | "source" | "dispatchOrigin">,
) =>
  message.role === "user" &&
  message.text.trim() !== "" &&
  message.dispatchOrigin !== "agent" &&
  message.dispatchOrigin !== "automation" &&
  (message.source === "native" || message.source === "async-user-input") &&
  !message.id.startsWith("external:") &&
  !message.id.startsWith("agent:");

function ownerInterventions(
  thread: OrchestrationThread,
  firstUserMessageId: string | undefined,
  homeDir: string,
): ExternalThreadDigestOwnerIntervention[] {
  const messages = thread.messages
    .filter((message) => message.id !== firstUserMessageId && isOwnerMessage(message))
    .map((message) => ({
      kind: "message" as const,
      text: safeText(message.text, EXTERNAL_DIGEST_MAX_OWNER_INTERVENTION_CHARS, homeDir),
      createdAt: message.createdAt,
    }));
  // The projector records `turn.stop-requested` only for a Stop the user requested.
  const stops = thread.activities
    .filter((activity) => activity.kind === "turn.stop-requested")
    .map((activity) => ({
      kind: "stop" as const,
      text: "Stop requested",
      createdAt: activity.createdAt,
    }));
  return [...messages, ...stops]
    .toSorted((left, right) => left.createdAt.localeCompare(right.createdAt))
    .slice(-EXTERNAL_DIGEST_MAX_OWNER_INTERVENTIONS);
}

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};

function pendingQuestion(
  thread: OrchestrationThread,
  homeDir: string,
): ExternalThreadDigestPendingQuestion | null {
  const latest = thread.activities.findLast(
    (activity) =>
      activity.kind === "user-input.requested" || activity.kind === "user-input.resolved",
  );
  if (latest?.kind !== "user-input.requested") return null;
  const questions = asRecord(latest.payload).questions;
  if (!Array.isArray(questions)) return null;
  const entries = questions.map(asRecord);
  const text = entries
    .flatMap((entry) => (typeof entry.question === "string" ? [entry.question] : []))
    .join(" / ");
  if (text.trim() === "") return null;
  return {
    text: safeText(text, EXTERNAL_DIGEST_MAX_PENDING_QUESTION_CHARS, homeDir),
    options: entries
      .flatMap((entry) => (Array.isArray(entry.options) ? entry.options : []))
      .flatMap((option) => {
        const label = asRecord(option).label;
        return typeof label === "string" && label.trim() !== "" ? [label] : [];
      })
      .slice(0, EXTERNAL_DIGEST_MAX_PENDING_OPTIONS)
      .map((label) => safeText(label, EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS, homeDir)),
  };
}

export function buildExternalThreadDigest(
  thread: OrchestrationThread,
  homeDir: string = homedir(),
): ExternalThreadDigestResult {
  const status = deriveAgentThreadStatus(thread);
  const recentTurns: ExternalThreadDigestTurn[] = thread.messages
    .filter(
      (message): message is typeof message & { role: "user" | "assistant" } =>
        (message.role === "user" || message.role === "assistant") &&
        message.text.trim() !== "" &&
        !(message.role === "assistant" && isProviderApiErrorText(message.text)),
    )
    .slice(-EXTERNAL_DIGEST_MAX_TURNS)
    .map((message) => ({
      role: message.role,
      summary: safeText(message.text, EXTERNAL_ACTIVITY_MAX_SUMMARY_CHARS, homeDir),
    }));
  const lastError = thread.session?.lastError?.trim();
  const firstUserMessage = thread.messages.find(
    (message) => message.role === "user" && message.text.trim() !== "",
  );
  return {
    untrusted: true,
    threadId: thread.id,
    projectId: thread.projectId,
    title: safeText(thread.title, EXTERNAL_DIGEST_MAX_TITLE_CHARS, homeDir),
    state: status,
    blocked:
      status === "waiting-for-approval"
        ? "approval"
        : status === "waiting-for-user-input"
          ? "user-input"
          : null,
    recentTurns,
    lastError: lastError
      ? safeText(lastError, EXTERNAL_DIGEST_MAX_LAST_ERROR_CHARS, homeDir)
      : null,
    originalRequest: firstUserMessage
      ? safeText(firstUserMessage.text, EXTERNAL_DIGEST_MAX_ORIGINAL_REQUEST_CHARS, homeDir)
      : null,
    ownerInterventions: ownerInterventions(thread, firstUserMessage?.id, homeDir),
    pendingQuestion: status === "waiting-for-user-input" ? pendingQuestion(thread, homeDir) : null,
    updatedAt: thread.updatedAt,
  };
}
