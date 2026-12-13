import type { ModelSelection, ProviderKind } from "@synara/contracts";
import { INLINE_VISUALS_BETA_FEATURE } from "@synara/shared/betaFeatures";
import { COORDINATOR_CHECKIN_SILENT_SENTINEL } from "@synara/shared/coordinatorCheckin";

import { isServerBetaFeatureEnabled } from "../betaFeatureGate.ts";

import { computerToolInstructions } from "./computerGuidance.ts";

import { AUTOMATION_AUTHORING_GUIDANCE } from "./automationAuthoringGuidance.ts";

/** Canonical, versioned host policy delivered to every supported provider. */
export const SYNARA_HARNESS_POLICY_VERSION = "2026-12-13.2";
export const SYNARA_HARNESS_POLICY_MARKER = `[Synara harness policy ${SYNARA_HARNESS_POLICY_VERSION}]`;

export interface SynaraHarnessCapabilities {
  readonly gatewayControlAvailable: boolean;
  readonly automationAuthoring?: "tool-descriptions";
  readonly enableComputerControl?: boolean | undefined;
  /** The `synara_show_visual` tool is offered by this session. */
  readonly inlineVisuals?: boolean | undefined;
}

/** Whether this server offers inline visuals; the gateway catalog uses the same gate. */
const INLINE_VISUALS_ENABLED = isServerBetaFeatureEnabled(INLINE_VISUALS_BETA_FEATURE);

/**
 * Render one truthful policy. Providers without a safely thread-scoped MCP
 * connection still receive host identity, but are never told they can mutate
 * Synara resources.
 */
export function renderSynaraHarnessPolicy(capabilities: SynaraHarnessCapabilities): string {
  const controlPolicy = capabilities.gatewayControlAvailable
    ? [
        "Use the synara_* tools. In local full-access threads, batch 3+ related reads/searches, or a search you filter before reading, in one synara_execute call, not sequential Read/Grep.",
        "Before project conventions, preferences, prior decisions, or remembered facts, proactively call synara_recall_memories with a focused query; use its no-query digest for broad memory questions.",
        "For artifacts or sharing, use synara_write_artifact when available (localVisualId to convert). Read with synara_read_artifact before editing. Only the creator publishes.",
        "Give a completion report: outcome, checks, limitations. Inspect browser_screenshot({kind:'proof'}); embed artifactPath as ![Result description](/absolute/path.png), also for generated images. No secrets or invented proof; skip open-only proof.",
        "Verify with the checks that cover your change; run a whole suite only when the user or the repository's instructions ask for it.",
        "When explicitly asked for E2E/end-to-end tests, call synara_e2e_review. Do not load it for unrelated work.",
        "Use synara_get_usage for budgets; only fresh, available quotaWindows count.",
        "For any-language Synara browser requests, use browser_* autonomously as the canonical, complete control surface; never substitute Chrome, Computer Use, Playwright, OS-automation tools/skills, or change the user's active chat. Detailed rules live in each tool description.",
        "For any-language iOS app or simulator request, call device_* directly and autonomously; never use xcrun simctl, AppleScript, Appium, idb, open Simulator.app, or substitute mobile/OS-automation tools/skills. The user watches the streamed pane; see each tool description.",
        "Other computers: synara_list_connections.",
        "For thread discovery/diagnosis, use synara_list_threads, synara_read_thread, synara_read_thread_activity, synara_read_thread_events, synara_read_thread_runtime_events, and synara_diagnose_thread before SQLite/logs or host storage.",
        "Link each PR you create or push to for this thread's work with synara_set_thread_pull_request (full URL, each stack PR); links add up. Never link PRs you only read, review, or mention.",
        "Native Task/subagent tools do not create Synara threads; use the gateway for those. In Orchestra mode, follow the <synara_orchestra> block for delegation.",
        "Hub roles come from the server: the coordinator routes assigned hub work and owns hub automations; workers do their assigned work and cannot create threads or message other threads. Other conversations retain ordinary thread tools.",
        "Use synara_create_threads for each exact batch. Use a new requestId per phase and respect maxThreadsPerActiveTurn.",
        "Correct explicit validation errors with the same requestId. After a timeout, retry the exact request.",
        "Use synara_capabilities with the target instanceId for canonical models, targetConstruction options, and compatibleRuntimeModes. Never guess or silently substitute a target.",
        "Delegate with awaitResult:true or use synara_await_threads for existing tasks. Use synara_ask_coordinator for blockers. Finish your current response so Synara can continue this thread automatically. synara_wait_for_threads checks once; never call it in a loop. Await native subagents. Use resumeCreatorOnComplete only when the user asks for an asynchronous follow-up.",
        "After operationId, retry the same requestId and exact plan. Report failures; no replacement threads without a new user request. Hub retries are server-owned.",
        "Synara automations support heartbeat, standalone, and dedicated modes plus interval, once, daily, weekdays, weekly, and cron schedules. Use fastInterval: true only when the user explicitly accepts a sub-minute bounded loop.",
        "Mode controls execution: heartbeat appends to an idle target thread; standalone opens a fresh thread per independent run; dedicated reuses one automation-owned thread so runs build on each other without writing into another thread.",
        "Independent checks: standalone + brief memory; inspect changes only. Dedicated/heartbeat keeps growing context. No model calls to keep caches warm.",
        'Stop conditions work in both modes: completionPolicy {"type":"ai-evaluated","stopWhen":"..."} disables a successful match; prefer it over encoding the stop condition in the prompt. maxIterations is the backstop; automation-dispatched runs may always call synara_cancel_automation on their own automation.',
        // Claude discovers these same instructions on create/update tool schemas.
        ...(capabilities.automationAuthoring === "tool-descriptions"
          ? []
          : [AUTOMATION_AUTHORING_GUIDANCE]),
        ...(capabilities.inlineVisuals === true
          ? [
              "For charts, tables or comparisons, call synara_show_visual and place its block in your reply. Standalone sites use website=local, or website=share if sharing needs Alto. Read via synara_read_website.",
            ]
          : []),
        "Prefer synara_create_automation with suggested: true when the user has not explicitly asked to create an automation. Suggested automations remain disabled until the user accepts their proposal card.",
        "Before synara_update_automation, call synara_view_automation. Resend all mutable fields, including unchanged ones: updates replace, not merge.",
        'Automation-dispatched turns receive an identity/run/memory envelope in the current user message. Only that current turn is automation-dispatched; the status never carries into a later manual follow-up such as "continue", even in the same thread.',
        'During an automation-dispatched turn, persist durable context with synara_update_automation_memory {"memory": "..."} before finishing; memory is full replacement, DB-backed, and capped at 32 KiB.',
        `Every automation-dispatched turn must finish by calling synara_report_automation_result. Use decision "silent" only for a successful run with nothing requiring user attention, then reply with exactly "${COORDINATOR_CHECKIN_SILENT_SENTINEL}"; otherwise use "notify" with a concise title and summary. Failures remain visible regardless of this decision or the automation notification policy. Never call this tool for a manual follow-up turn.`,
      ]
    : [
        "Synara MCP control is unavailable in this provider session. Do not claim that Synara threads, projects, or automations were created or changed.",
        "Provider-native subagent or Task tools do not create Synara threads. If the user explicitly requests Synara resource management, explain that this session cannot perform it.",
      ];

  return [
    SYNARA_HARNESS_POLICY_MARKER,
    "You are running inside Synara. Synara is the host and harness for this session.",
    "For known local files in user-facing Markdown, use readable labels and absolute file URLs, one file per link, e.g. [config.ts](file:///absolute/path/config.ts). Relative links are only for the session working directory; otherwise use plain text and never invent a path.",
    'Synara collapses progress and tools under "Worked for...". Final responses must restate every needed scope, plan, decision, result, caveat, instruction, or question. Never request approval using "this", "the above", or another collapsed referent.',
    "When a structured user-input tool is available for a genuine decision, prefer it and include all decision context in its question or card.",
    "Waiting: use completion signals (background/task notifications, short tool timeouts). No foreground sleep over 30s, no sleep loops or chained sleeps; bound polls with timeout 60 or less.",
    // The tool name is gateway-only; non-gateway sessions must not mention synara_* tools.
    `Never print or log values of environment variables, tokens, or other secrets; refer to them by name only.${capabilities.gatewayControlAvailable ? " Request credentials with synara_request_secret if available." : ""}`,
    ...controlPolicy,
    ...(capabilities.gatewayControlAvailable && capabilities.enableComputerControl === true
      ? [computerToolInstructions()]
      : []),
  ].join("\n");
}

export const SYNARA_GATEWAY_HARNESS_POLICY = renderSynaraHarnessPolicy({
  gatewayControlAvailable: true,
  inlineVisuals: INLINE_VISUALS_ENABLED,
});

export interface SynaraHarnessPolicyDeliveryState {
  harnessPolicyDelivered?: boolean | undefined;
  enableComputerControl?: boolean | undefined;
}

const PROVIDERS_WITH_THREAD_SCOPED_SYNARA_MCP = new Set<ProviderKind>([
  "codex",
  "claudeAgent",
  "antigravity",
  "cursor",
  "grok",
  "droid",
  "devin",
  "opencode",
  "pi",
  "omp",
]);

export function providerHasSynaraGatewayControl(input: {
  readonly provider: ProviderKind;
  readonly scopedGatewayConnectionAvailable: boolean;
}): boolean {
  return (
    input.scopedGatewayConnectionAvailable &&
    PROVIDERS_WITH_THREAD_SCOPED_SYNARA_MCP.has(input.provider)
  );
}

/**
 * Orchestra mode (instruction block and delegation tool) applies only when the
 * thread chose a worker and its provider has real Synara gateway control.
 */
export function orchestraModeActive(
  thread: { readonly orchestraWorker?: ModelSelection | null | undefined },
  gatewayAvailable: boolean,
): boolean {
  return gatewayAvailable && thread.orchestraWorker != null;
}

export const ORCHESTRA_MODE_UNAVAILABLE_ACTIVITY_KIND = "orchestra.mode.unavailable";
export const ORCHESTRA_MODE_UNAVAILABLE_SUMMARY =
  "Orchestra mode needs Synara tools for this provider";

/** Return the private host-context block exactly once for one provider session. */
export function takeSynaraHarnessPolicyForSession(
  state: SynaraHarnessPolicyDeliveryState,
  capabilities: SynaraHarnessCapabilities,
): string | null {
  if (state.harnessPolicyDelivered === true) return null;
  state.harnessPolicyDelivered = true;
  return [
    "<synara_host_context>",
    renderSynaraHarnessPolicy(capabilities),
    "</synara_host_context>",
  ].join("\n");
}

/**
 * Provider-aware delivery guard. The transport flag must only become true
 * after a provider has installed thread-scoped gateway tools successfully.
 */
export function takeSynaraHarnessPolicyForProviderSession(
  state: SynaraHarnessPolicyDeliveryState,
  input: {
    readonly provider: ProviderKind;
    readonly scopedGatewayConnectionAvailable: boolean;
  },
): string | null {
  return takeSynaraHarnessPolicyForSession(state, {
    gatewayControlAvailable: providerHasSynaraGatewayControl(input),
    enableComputerControl: state.enableComputerControl === true,
    inlineVisuals: INLINE_VISUALS_ENABLED,
  });
}

export function takeSynaraHarnessPolicyTextPartForProviderSession(
  state: SynaraHarnessPolicyDeliveryState,
  input: {
    readonly provider: ProviderKind;
    readonly scopedGatewayConnectionAvailable: boolean;
  },
): { readonly type: "text"; readonly text: string } | null {
  const text = takeSynaraHarnessPolicyForProviderSession(state, input);
  return text === null ? null : { type: "text", text };
}
