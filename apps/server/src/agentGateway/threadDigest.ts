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
  EXTERNAL_DIGEST_MAX_TITLE_CHARS,
  EXTERNAL_DIGEST_MAX_TURNS,
  type ExternalThreadDigestResult,
  type ExternalThreadDigestTurn,
  type OrchestrationThread,
} from "@synara/contracts";
import { redactDiagnosticText } from "@synara/shared/diagnosticsRedaction";
import { isProviderApiErrorText } from "@synara/shared/providerApiErrorText";
import { deriveAgentThreadStatus } from "./threadSummary";

const safeText = (text: string, maxLength: number, homeDir: string) =>
  redactDiagnosticText(text.replace(/\s+/g, " ").trim(), { homeDir, maxLength });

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
    updatedAt: thread.updatedAt,
  };
}
