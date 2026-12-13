import { assert, describe, it } from "@effect/vitest";
import {
  COORDINATOR_CHECKIN_SILENT_SENTINEL,
  isSilentCoordinatorCheckinReply,
} from "@synara/shared/coordinatorCheckin";

import { PROJECT_BOT_HEARTBEAT_PROMPT } from "../projectAgent/projectBotPlaybook.ts";
import { AUTOMATION_AUTHORING_GUIDANCE } from "./automationAuthoringGuidance.ts";
import { SYNARA_E2E_REVIEW_GUIDANCE } from "./e2eReviewGuidance.ts";

import {
  orchestraModeActive,
  providerHasSynaraGatewayControl,
  renderSynaraHarnessPolicy,
  SYNARA_HARNESS_POLICY_MARKER,
  SYNARA_HARNESS_POLICY_VERSION,
  takeSynaraHarnessPolicyForProviderSession,
  takeSynaraHarnessPolicyTextPartForProviderSession,
  takeSynaraHarnessPolicyForSession,
} from "./harnessPolicy.ts";

describe("Synara harness policy", () => {
  it("orchestra mode stays inactive without gateway control", () => {
    const thread = {
      orchestraWorker: { provider: "codex" as const, model: "gpt-5.5" },
    };
    const gateway = (provider: "chatgpt" | "codex", scoped: boolean) =>
      providerHasSynaraGatewayControl({ provider, scopedGatewayConnectionAvailable: scoped });
    assert.isFalse(orchestraModeActive(thread, gateway("chatgpt", true)));
    assert.isFalse(orchestraModeActive(thread, gateway("codex", false)));
    assert.isTrue(orchestraModeActive(thread, gateway("codex", true)));
    assert.isFalse(orchestraModeActive({ orchestraWorker: null }, gateway("codex", true)));
  });

  it("an automation with nothing to report stays silent and still records its run", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    const sentinelReply = `reply with exactly "${COORDINATOR_CHECKIN_SILENT_SENTINEL}"`;
    assert.include(policy, "must finish by calling synara_report_automation_result");
    assert.include(policy, sentinelReply);
    assert.include(PROJECT_BOT_HEARTBEAT_PROMPT, sentinelReply);
    assert.notInclude(PROJECT_BOT_HEARTBEAT_PROMPT.replace(sentinelReply, ""), '"SILENT"');
    assert.isTrue(isSilentCoordinatorCheckinReply(COORDINATOR_CHECKIN_SILENT_SENTINEL));
  });

  it("includes never-print-secrets rule for every provider", () => {
    for (const gatewayControlAvailable of [true, false]) {
      const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable });
      assert.include(policy, "Never print or log values of environment variables");
      assert.include(policy, "refer to them by name only");
    }
    assert.include(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: true }),
      "synara_request_secret if available",
    );
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: false }),
      "synara_request_secret",
    );
  });

  it("marks the current policy version", () => {
    assert.equal(SYNARA_HARNESS_POLICY_VERSION, "2026-12-13.2");
    assert.equal(SYNARA_HARNESS_POLICY_MARKER, "[Synara harness policy 2026-12-13.2]");
  });

  it("points to batched reads without exceeding the shared prompt budget", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(policy, "in one synara_execute call, not sequential Read/Grep");
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: false }),
      "synara_execute",
    );
  });
  it("tells every provider not to block on long sleeps or sleep loops", () => {
    for (const gatewayControlAvailable of [true, false]) {
      const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable });
      assert.include(policy, "sleep over 30s");
      assert.include(policy, "no sleep loops or chained sleeps");
    }
  });

  it("keeps independent recurring checks out of growing conversations", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(policy, "Independent checks: standalone + brief memory");
    assert.include(policy, "inspect changes only");
    assert.include(policy, "Dedicated/heartbeat keeps growing context");
    assert.include(policy, "No model calls to keep caches warm");
  });

  it("defers duplicate automation authoring text while preserving tool routing and run rules", () => {
    const inline = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    const deferred = renderSynaraHarnessPolicy({
      gatewayControlAvailable: true,
      automationAuthoring: "tool-descriptions",
    });
    assert.equal(deferred, inline.replace(`${AUTOMATION_AUTHORING_GUIDANCE}\n`, ""));
    assert.include(deferred, "synara_create_automation");
    assert.include(deferred, "synara_view_automation");
    assert.include(deferred, "synara_report_automation_result");
    assert.include(deferred, "fastInterval: true only when the user explicitly accepts");
  });

  it("includes honest completion evidence and opt-in delegated E2E testing", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    for (const text of [
      "completion report",
      "artifactPath",
      "![Result description]",
      "explicitly asked",
      "synara_e2e_review",
      "Do not load it for unrelated work",
    ]) {
      assert.include(policy, text);
    }
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: false }),
      "browser_screenshot({kind:'proof'})",
    );
  });

  it("identifies Synara and explains exact batch coordination when MCP is available", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(policy, SYNARA_HARNESS_POLICY_MARKER);
    assert.include(policy, "Synara is the host and harness");
    assert.include(policy, "Use synara_create_threads for each exact batch");
    assert.include(policy, "new requestId per phase");
    assert.include(policy, "After a timeout, retry the exact request");
    assert.include(policy, "synara_wait_for_threads");
    assert.include(policy, "synara_await_threads");
    assert.include(policy, "awaitResult:true");
    assert.include(policy, "synara_ask_coordinator");
    assert.include(policy, "Finish your current response");
    assert.include(policy, "continue this thread automatically");
    assert.include(policy, "synara_set_thread_pull_request");
    for (const phrase of ["keep calling", "cancels the wait", "only polls"]) {
      assert.notInclude(policy, phrase);
    }
    assert.include(policy, "for this thread's work");
    assert.include(policy, "links add up");
    assert.include(policy, "only read, review, or mention");
    assert.include(policy, "use browser_* autonomously");
    assert.include(policy, "canonical, complete control surface");
    assert.include(policy, "never substitute Chrome");
    assert.include(policy, "user's active chat");
    assert.include(policy, "Detailed rules live in each tool description");
    assert.notInclude(policy, "BrowserInterruptedByHuman");
    assert.notInclude(policy, "start with browser_open");
    assert.include(policy, "do not create Synara threads");
    assert.include(policy, "specific 3–8 word outcome label");
    assert.include(policy, "Assume no chat context");
    assert.include(policy, "notify-versus-silent criteria");
    assert.include(policy, 'later manual follow-up such as "continue"');
    assert.include(policy, "Never call this tool for a manual follow-up turn");
    assert.include(policy, "proactively call synara_recall_memories");
    assert.include(policy, "project conventions, preferences, prior decisions");
    assert.include(policy, "no-query digest for broad memory questions");
  });

  it("asks agents to emit known absolute file URLs instead of invented relative links", () => {
    const gateway = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    const identityOnly = renderSynaraHarnessPolicy({ gatewayControlAvailable: false });

    for (const policy of [gateway, identityOnly]) {
      assert.include(policy, "[config.ts](file:///absolute/path/config.ts)");
      assert.include(policy, "Relative links are only for the session working directory");
      assert.include(policy, "use plain text and never invent a path");
    }
  });

  it("keeps final answers self-contained when intermediate progress is collapsed", () => {
    const gateway = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    const identityOnly = renderSynaraHarnessPolicy({ gatewayControlAvailable: false });

    for (const policy of [gateway, identityOnly]) {
      assert.include(policy, 'under "Worked for..."');
      assert.include(policy, "Final responses must restate every needed scope");
      assert.include(policy, 'Never request approval using "this", "the above"');
      assert.include(policy, "structured user-input tool");
      assert.include(policy, "include all decision context");
    }
  });

  it("never advertises gateway mutation to providers without scoped MCP", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: false });
    assert.include(policy, "Synara MCP control is unavailable");
    assert.notInclude(policy, "synara_write_artifact");
    assert.include(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: true }),
      "synara_write_artifact",
    );
    assert.notInclude(policy, "Use synara_create_threads for each exact batch");
  });

  it("delivers a private host-context block once per provider session", () => {
    const state: { harnessPolicyDelivered?: boolean } = {};
    assert.include(
      takeSynaraHarnessPolicyForSession(state, { gatewayControlAvailable: true }) ?? "",
      "<synara_host_context>",
    );
    assert.isNull(takeSynaraHarnessPolicyForSession(state, { gatewayControlAvailable: true }));

    // The text-part form ACP adapters inject obeys the same once-per-session latch.
    const partState: { harnessPolicyDelivered?: boolean } = {};
    const input = { provider: "cursor", scopedGatewayConnectionAvailable: true } as const;
    assert.include(
      takeSynaraHarnessPolicyTextPartForProviderSession(partState, input)?.text ?? "",
      SYNARA_HARNESS_POLICY_MARKER,
    );
    assert.isNull(takeSynaraHarnessPolicyTextPartForProviderSession(partState, input));
  });

  it("keeps OpenCode and Pi identity-only until scoped setup succeeds", () => {
    for (const provider of ["opencode", "pi"] as const) {
      const text =
        takeSynaraHarnessPolicyForProviderSession(
          {},
          { provider, scopedGatewayConnectionAvailable: false },
        ) ?? "";
      assert.include(text, SYNARA_HARNESS_POLICY_MARKER, provider);
      assert.include(text, "Synara MCP control is unavailable", provider);
      assert.notInclude(text, "Use synara_create_threads for each exact batch", provider);
    }
  });

  it("routes iOS work to device tools without embedding per-tool instructions", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(policy, "any-language iOS app or simulator request");
    assert.include(policy, "call device_* directly and autonomously");
    assert.include(policy, "never use xcrun simctl");
    assert.include(policy, "open Simulator.app");
    assert.include(policy, "user watches the streamed pane");
    assert.notInclude(policy, "device_list first");
    assert.notInclude(policy, "com.apple.Preferences");
  });

  it("keeps hub roles out of reach of a worker without loosening normal conversations", () => {
    // Sessions with gateway control get the hub role line; sessions without it
    // are told nothing about hub routing they cannot perform anyway.
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(policy, "Hub roles come from the server");
    assert.include(policy, "the coordinator routes assigned hub work and owns hub automations");
    assert.include(
      policy,
      "workers do their assigned work and cannot create threads or message other threads",
    );
    assert.include(policy, "Other conversations retain ordinary thread tools.");
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: false }),
      "Hub roles come from the server",
    );
  });

  it("defers delegation to the Orchestra block in Orchestra mode", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: true });
    assert.include(
      policy,
      "In Orchestra mode, follow the <synara_orchestra> block for delegation.",
    );
    assert.include(SYNARA_HARNESS_POLICY_MARKER, "2026-12-13.2");
    assert.include(SYNARA_E2E_REVIEW_GUIDANCE, "in Orchestra mode, use synara_delegate instead");
  });

  it("keeps the gateway policy below its prompt budget", () => {
    // Role, waiting, batched-read and secrets guidance add one line each (plus upstream's
    // one-file-per-link rule, and upstream 2.2.0's artifact and verification lines); keep the
    // optional visual guidance in its own budget.
    assert.isAtMost(renderSynaraHarnessPolicy({ gatewayControlAvailable: true }).length, 7_050);
    assert.isAtMost(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true }).length,
      7_250,
    );
  });

  it("points to synara_show_visual only when the session can call it", () => {
    const visualLine = "call synara_show_visual and place its block in your reply";
    const sites = renderSynaraHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true });
    assert.include(sites, "website=local");
    assert.include(sites, "website=share");
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: false }),
      "synara_show_visual",
    );
    assert.include(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: true, inlineVisuals: true }),
      visualLine,
    );
    assert.notInclude(renderSynaraHarnessPolicy({ gatewayControlAvailable: true }), visualLine);
    assert.notInclude(
      renderSynaraHarnessPolicy({ gatewayControlAvailable: false, inlineVisuals: true }),
      visualLine,
    );
  });

  it("withholds device guidance from sessions with no gateway control", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: false });

    // Promising tools this session cannot reach would be a lie.
    assert.notInclude(policy, "device_list");
    assert.notInclude(policy, "device_describe_ui");
  });

  it("withholds the memory contract from sessions with no gateway control", () => {
    const policy = renderSynaraHarnessPolicy({ gatewayControlAvailable: false });

    // The synara memory tools do not exist there; advertising them would send
    // the agent hunting for tools it can never call.
    assert.notInclude(policy, "synara_recall_memories");
    assert.notInclude(policy, "synara_remember");
  });
  it("includes Computer tool guidance only when the session can use Computer", () => {
    for (const gatewayControlAvailable of [true, false] as const) {
      for (const enableComputerControl of [true, false, undefined] as const) {
        const policy = renderSynaraHarnessPolicy({
          gatewayControlAvailable,
          ...(enableComputerControl === undefined ? {} : { enableComputerControl }),
        });
        const scope = `${gatewayControlAvailable}/${enableComputerControl}`;
        if (gatewayControlAvailable && enableComputerControl === true) {
          assert.include(policy, "## Synara computer use", scope);
          assert.include(policy, "The computer_* tools are live on this session", scope);
        } else {
          assert.notInclude(policy, "## Synara computer use", scope);
          assert.notInclude(policy, "computer_", scope);
          assert.notInclude(policy, "turn Computer control on in Settings", scope);
        }
      }
    }
  });
});

it("adds Computer guidance only for an explicitly enabled scoped session across all providers", () => {
  const providers = [
    "codex",
    "claudeAgent",
    "cursor",
    "grok",
    "droid",
    "devin",
    "opencode",
    "pi",
    "antigravity",
  ] as const;
  for (const provider of providers) {
    const off = takeSynaraHarnessPolicyForProviderSession(
      {},
      { provider, scopedGatewayConnectionAvailable: true },
    );
    const explicitOff = takeSynaraHarnessPolicyForProviderSession(
      { enableComputerControl: false },
      { provider, scopedGatewayConnectionAvailable: true },
    );
    assert.strictEqual(off, explicitOff);
    assert.notInclude(off ?? "", "## Synara computer use");
    assert.notInclude(off ?? "", "computer_", provider);
    const state = { enableComputerControl: true };
    const on =
      takeSynaraHarnessPolicyForProviderSession(state, {
        provider,
        scopedGatewayConnectionAvailable: true,
      }) ?? "";
    assert.equal(on.split("## Synara computer use").length - 1, 1, provider);
    assert.include(on, "never replay it");
    assert.isNull(
      takeSynaraHarnessPolicyForProviderSession(state, {
        provider,
        scopedGatewayConnectionAvailable: true,
      }),
    );
    assert.notInclude(
      takeSynaraHarnessPolicyForProviderSession(
        { enableComputerControl: true },
        { provider, scopedGatewayConnectionAvailable: false },
      ) ?? "",
      "## Synara computer use",
    );
  }
});
