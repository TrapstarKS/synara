import { assert, describe, it } from "@effect/vitest";
import {
  DEFAULT_MODEL_BY_PROVIDER,
  type ModelSelection,
  type ProviderKind,
  type ProviderModelDescriptor,
} from "@synara/contracts";
import { Effect } from "effect";

import type { ProviderDiscoveryServiceShape } from "../provider/Services/ProviderDiscoveryService.ts";
import {
  AgentGatewayTargetError,
  agentGatewayTargetOptionGuidance,
  CLAUDE_AUTO_MODEL_DESCRIPTOR,
  resolveAgentGatewayTarget,
  resolveOrchestraWorkerTarget,
  type ClaudeAutoPoolProbe,
} from "./targetResolver.ts";

const discovery = {
  listModels: ({ provider }: { provider: string }) =>
    Effect.succeed({
      source: "test",
      models:
        provider === "codex"
          ? [
              {
                slug: "gpt-5.6-terra",
                name: "GPT-5.6 Terra",
                supportedReasoningEfforts: [
                  { value: "low", label: "Low" },
                  { value: "high", label: "High" },
                ],
              },
            ]
          : [],
    }),
} as unknown as ProviderDiscoveryServiceShape;

function makeEffortDescriptor(slug: string, value: string): ProviderModelDescriptor {
  return {
    slug,
    name: slug,
    supportedReasoningEfforts: [{ value, label: value }],
  };
}

function makeVariantDescriptor(slug: string): ProviderModelDescriptor {
  return {
    slug,
    name: slug,
    optionDescriptors: [
      {
        id: "variant",
        label: "Variant",
        type: "select",
        options: [{ id: "high", label: "High" }],
      },
    ],
  };
}

describe("agent gateway target resolver", () => {
  it.effect(
    "uses discovered Claude Auto capability instead of caller claims, including aliases",
    () =>
      Effect.gen(function* () {
        for (const supported of [true, false, undefined]) {
          const target = {
            provider: "claudeAgent" as const,
            model: "sonnet",
            supportsAutoMode: supported !== true,
            options: { autoCompactWindow: "200k" },
          };
          const result = yield* resolveAgentGatewayTarget({
            target,
            discovery: {
              listModels: () =>
                Effect.succeed({
                  models: [
                    {
                      slug: "sonnet",
                      name: "Sonnet",
                      resolvedModel: "claude-sonnet-5",
                      ...(supported !== undefined ? { supportsAutoMode: supported } : {}),
                      optionDescriptors: [
                        {
                          id: "autoCompactWindow",
                          label: "Context",
                          type: "select",
                          options: [{ id: "200k", label: "200k" }],
                        },
                      ],
                    },
                  ],
                }),
            } as unknown as ProviderDiscoveryServiceShape,
          });
          assert.deepEqual(result, {
            provider: "claudeAgent",
            model: "claude-sonnet-5",
            options: target.options,
            ...(supported !== undefined ? { supportsAutoMode: supported } : {}),
          });
        }
        const fallback = yield* resolveAgentGatewayTarget({
          target: {
            provider: "claudeAgent",
            model: DEFAULT_MODEL_BY_PROVIDER.claudeAgent,
            supportsAutoMode: true,
          },
          discovery: {
            listModels: () => Effect.succeed({ models: [] }),
          } as unknown as ProviderDiscoveryServiceShape,
        });
        assert.notProperty(fallback, "supportsAutoMode");
      }),
  );

  it.effect("accepts a Claude picker id resolved from one discovered non-default alias", () =>
    Effect.gen(function* () {
      const claudeDiscovery = {
        listModels: () =>
          Effect.succeed({
            models: [
              {
                slug: "default",
                name: "Default",
                resolvedModel: "claude-opus-6[1m]",
              },
              {
                slug: "opus[1m]",
                name: "Opus",
                resolvedModel: "claude-opus-6[1m]",
                supportsAutoMode: true,
                optionDescriptors: [
                  {
                    id: "autoCompactWindow",
                    label: "Context",
                    type: "select" as const,
                    options: [{ id: "200k", label: "200k" }],
                  },
                ],
              },
            ],
          }),
      } as unknown as ProviderDiscoveryServiceShape;

      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: { provider: "claudeAgent", model: "claude-opus-6" },
          discovery: claudeDiscovery,
        }),
        { provider: "claudeAgent", model: "claude-opus-6", supportsAutoMode: true },
      );
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: {
            provider: "claudeAgent",
            model: "claude-opus-6",
            options: { autoCompactWindow: "200k" },
          },
          discovery: claudeDiscovery,
        }),
        {
          provider: "claudeAgent",
          model: "claude-opus-6",
          options: { autoCompactWindow: "200k" },
          supportsAutoMode: true,
        },
      );
    }),
  );

  it.effect("stores the concrete id Claude Code resolved for a discovered alias", () =>
    Effect.gen(function* () {
      // Claude Code resolves `fable` to its newest release while Synara's static
      // alias table can still name an older one. A thread that kept the alias
      // ran the first turn on one model and later turns on the other.
      const claudeDiscovery = {
        listModels: () =>
          Effect.succeed({
            models: [
              { slug: "default", name: "Default", resolvedModel: "claude-opus-6[1m]" },
              {
                slug: "fable",
                name: "Fable 5.2",
                resolvedModel: "claude-fable-5-2",
                supportsAutoMode: true,
                supportedReasoningEfforts: [{ value: "high", label: "High" }],
              },
              { slug: "opus[1m]", name: "Opus", resolvedModel: "claude-opus-6" },
              { slug: "claude-fable-5-1", name: "Fable 5.1", resolvedModel: "claude-fable-5-1" },
              { slug: "team-sonnet", name: "Team Sonnet" },
            ],
          }),
      } as unknown as ProviderDiscoveryServiceShape;
      const resolveModel = (model: string) =>
        resolveAgentGatewayTarget({
          target: { provider: "claudeAgent", model },
          discovery: claudeDiscovery,
        }).pipe(Effect.map((target) => target.model));

      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: { provider: "claudeAgent", model: "fable", options: { effort: "high" } },
          discovery: claudeDiscovery,
        }),
        {
          provider: "claudeAgent",
          model: "claude-fable-5-2",
          options: { effort: "high" },
          supportsAutoMode: true,
        },
      );
      // The requested context qualifier survives when the resolved id lacks one.
      assert.equal(yield* resolveModel("opus[1m]"), "claude-opus-6[1m]");
      // Concrete ids, aliases discovery did not resolve, and the account default stay as sent.
      assert.equal(yield* resolveModel("claude-fable-5-2"), "claude-fable-5-2");
      assert.equal(yield* resolveModel("claude-fable-5-1"), "claude-fable-5-1");
      assert.equal(yield* resolveModel("team-sonnet"), "team-sonnet");
      assert.equal(yield* resolveModel("default"), "default");
    }),
  );

  it.effect("rejects an ambiguous Claude resolved id", () =>
    Effect.gen(function* () {
      const result = yield* resolveAgentGatewayTarget({
        target: { provider: "claudeAgent", model: "claude-opus-6" },
        discovery: {
          listModels: () =>
            Effect.succeed({
              models: [
                { slug: "opus", name: "Opus", resolvedModel: "claude-opus-6[1m]" },
                { slug: "team-opus", name: "Team Opus", resolvedModel: "claude-opus-6[1m]" },
              ],
            }),
        } as unknown as ProviderDiscoveryServiceShape,
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(result.code, "model_unavailable");
    }),
  );

  it.effect("builds examples from the exact model restrictions and preserves option types", () =>
    Effect.gen(function* () {
      const codexCatalog = {
        provider: "codex" as const,
        defaultModel: "gpt-5.5",
        enabled: true,
        available: true,
        models: [
          {
            slug: "gpt-5.6-terra",
            name: "GPT-5.6 Terra",
            supportedReasoningEfforts: [
              { value: "low", label: "Low" },
              { value: "high", label: "High" },
            ],
          },
        ],
      };
      const codexGuidance = agentGatewayTargetOptionGuidance(codexCatalog);
      assert.deepEqual(codexGuidance.exampleTarget, {
        provider: "codex",
        instanceId: "codex",
        model: "gpt-5.6-terra",
        options: { reasoningEffort: "low" },
      });
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: codexGuidance.exampleTarget!,
          discovery,
        }),
        codexGuidance.exampleTarget,
      );

      const antigravityGuidance = agentGatewayTargetOptionGuidance({
        provider: "antigravity",
        defaultModel: "Gemini 3.5 Flash",
        enabled: true,
        available: true,
        models: [
          {
            slug: "Gemini 3.5 Flash",
            name: "Gemini 3.5 Flash",
            supportedReasoningEfforts: [
              { value: "low", label: "Low" },
              { value: "high", label: "High" },
            ],
          },
        ],
      });
      assert.deepEqual(antigravityGuidance.exampleTarget?.options, {
        reasoningEffort: "low",
      });
      const reasoningEffort = antigravityGuidance.providerOptions.find(
        (option) => option.key === "reasoningEffort",
      );
      assert.equal(reasoningEffort?.valueType, "string");
      assert.deepEqual(reasoningEffort?.allowedValues, []);
      assert.deepEqual(
        antigravityGuidance.optionsByModel["Gemini 3.5 Flash"]?.find(
          (option) => option.key === "reasoningEffort",
        )?.allowedValues,
        ["low", "high"],
      );
      const antigravityDiscovery = {
        listModels: () =>
          Effect.succeed({
            source: "test",
            models: [
              {
                slug: "Gemini 3.5 Flash",
                name: "Gemini 3.5 Flash",
                supportedReasoningEfforts: [
                  { value: "low", label: "Low" },
                  { value: "high", label: "High" },
                ],
              },
            ],
          }),
      } as unknown as ProviderDiscoveryServiceShape;
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: antigravityGuidance.exampleTarget!,
          discovery: antigravityDiscovery,
        }),
        antigravityGuidance.exampleTarget,
      );
    }),
  );

  it.effect("rejects a guessed model slug before creation", () =>
    Effect.gen(function* () {
      const result = yield* resolveAgentGatewayTarget({
        target: { provider: "codex", model: "gpt-5.6-terra-low" },
        discovery,
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(result.code, "model_unavailable");
    }),
  );

  it.effect("accepts the advertised OpenCode agent key without accepting arbitrary keys", () =>
    Effect.gen(function* () {
      const optionDiscovery = {
        listModels: () =>
          Effect.succeed({
            source: "test",
            models: [
              {
                slug: "openai/gpt-5",
                name: "OpenAI GPT-5",
                optionDescriptors: [
                  {
                    id: "variant",
                    label: "Variant",
                    type: "select" as const,
                    options: [{ id: "high", label: "High" }],
                  },
                ],
              },
            ],
          }),
      } as unknown as ProviderDiscoveryServiceShape;
      const accepted = {
        provider: "opencode" as const,
        model: "openai/gpt-5",
        options: { variant: "high" },
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({ target: accepted, discovery: optionDiscovery }),
        accepted,
      );
      const explicitAgent = {
        provider: "opencode" as const,
        model: "openai/gpt-5",
        options: { agent: "build" },
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({ target: explicitAgent, discovery: optionDiscovery }),
        explicitAgent,
      );
      const result = yield* resolveAgentGatewayTarget({
        target: {
          provider: "opencode",
          model: "openai/gpt-5",
          options: { inventedOption: "invented-value" },
        } as unknown as ModelSelection,
        discovery: optionDiscovery,
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(result.code, "model_option_unavailable");

      const guidance = agentGatewayTargetOptionGuidance({
        provider: "opencode",
        defaultModel: "opencode/big-pickle",
        enabled: true,
        available: true,
        models: (yield* optionDiscovery.listModels({ provider: "opencode" })).models,
      });
      assert.deepEqual(guidance.alternativeOptionKeys, ["agent"]);
    }),
  );

  it.effect("validates every advertised provider option from the same guidance rules", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<{
        readonly provider: ProviderKind;
        readonly descriptor: ProviderModelDescriptor;
        readonly optionKey: string;
        readonly acceptedValue: string;
        readonly rejectedValue: string;
      }> = [
        {
          provider: "codex",
          descriptor: makeEffortDescriptor("codex-model", "low"),
          optionKey: "reasoningEffort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "cursor",
          descriptor: makeEffortDescriptor("cursor-model", "low"),
          optionKey: "reasoningEffort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "grok",
          descriptor: makeEffortDescriptor("grok-model", "low"),
          optionKey: "reasoningEffort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "droid",
          descriptor: makeEffortDescriptor("droid-model", "low"),
          optionKey: "reasoningEffort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "claudeAgent",
          descriptor: makeEffortDescriptor("claude-model", "low"),
          optionKey: "effort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "pi",
          descriptor: makeEffortDescriptor("pi-model", "low"),
          optionKey: "thinkingLevel",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "omp",
          descriptor: makeEffortDescriptor("omp-model", "max"),
          optionKey: "thinkingLevel",
          acceptedValue: "max",
          rejectedValue: "invented",
        },
        {
          provider: "antigravity",
          descriptor: makeEffortDescriptor("antigravity-model", "low"),
          optionKey: "reasoningEffort",
          acceptedValue: "low",
          rejectedValue: "invented",
        },
        {
          provider: "opencode",
          descriptor: makeVariantDescriptor("opencode-model"),
          optionKey: "variant",
          acceptedValue: "high",
          rejectedValue: "invented",
        },
        {
          provider: "opencode",
          descriptor: makeVariantDescriptor("opencode-model"),
          optionKey: "agent",
          acceptedValue: "build",
          rejectedValue: "",
        },
      ];

      for (const provider of new Set(cases.map((entry) => entry.provider))) {
        const providerCases = cases.filter((entry) => entry.provider === provider);
        const descriptor = providerCases[0]!.descriptor;
        const guidance = agentGatewayTargetOptionGuidance({
          provider,
          defaultModel: descriptor.slug,
          enabled: true,
          available: true,
          models: [descriptor],
        });
        assert.deepEqual(
          guidance.providerOptions.map((rule) => rule.key).toSorted(),
          providerCases.map((entry) => entry.optionKey).toSorted(),
        );

        const providerDiscovery = {
          listModels: () => Effect.succeed({ source: "test", models: [descriptor] }),
        } as unknown as ProviderDiscoveryServiceShape;
        for (const entry of providerCases) {
          const accepted = {
            provider,
            model: descriptor.slug,
            options: { [entry.optionKey]: entry.acceptedValue },
          } as unknown as ModelSelection;
          assert.deepEqual(
            yield* resolveAgentGatewayTarget({ target: accepted, discovery: providerDiscovery }),
            accepted,
          );

          const rejected = yield* resolveAgentGatewayTarget({
            target: {
              provider,
              model: descriptor.slug,
              options: { [entry.optionKey]: entry.rejectedValue },
            } as unknown as ModelSelection,
            discovery: providerDiscovery,
          }).pipe(
            Effect.map(() => ({ code: "unexpected-success" })),
            Effect.catch((error) => Effect.succeed(error)),
          );
          assert.equal(rejected.code, "model_option_unavailable");
        }
      }
    }),
  );
  it.effect("accepts OMP's max thinking level via the global routing rule on a bare model", () =>
    Effect.gen(function* () {
      // A bare descriptor (no supportedReasoningEfforts, no optionDescriptors) forces
      // validateEffortOption's global fallback (rule.allowedValues) — the only path that
      // consults OMP_THINKING_LEVEL_OPTIONS, the set that distinguishes omp from pi by
      // adding "max". The sibling table test advertises per-model efforts and so never
      // reaches this fallback; without this case, reverting the omp arm to
      // PI_THINKING_LEVEL_OPTIONS would leave the suite green.
      const descriptor: ProviderModelDescriptor = { slug: "omp-bare", name: "omp-bare" };
      const providerDiscovery = {
        listModels: () => Effect.succeed({ source: "test", models: [descriptor] }),
      } as unknown as ProviderDiscoveryServiceShape;

      const accepted = yield* resolveAgentGatewayTarget({
        target: {
          provider: "omp",
          model: "omp-bare",
          options: { thinkingLevel: "max" },
        } as unknown as ModelSelection,
        discovery: providerDiscovery,
      });
      assert.deepEqual(accepted, {
        provider: "omp",
        model: "omp-bare",
        options: { thinkingLevel: "max" },
      });

      const rejected = yield* resolveAgentGatewayTarget({
        target: {
          provider: "omp",
          model: "omp-bare",
          options: { thinkingLevel: "invented" },
        } as unknown as ModelSelection,
        discovery: providerDiscovery,
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(rejected.code, "model_option_unavailable");
    }),
  );

  it("keeps Devin modelVariant custom instead of suggesting effort labels", () => {
    const descriptor = makeEffortDescriptor("devin-model", "low");
    const guidance = agentGatewayTargetOptionGuidance({
      provider: "devin",
      defaultModel: descriptor.slug,
      enabled: true,
      available: true,
      models: [descriptor],
    });
    assert.deepEqual(
      guidance.optionsByModel[descriptor.slug]?.find((option) => option.key === "modelVariant"),
      {
        key: "modelVariant",
        valueType: "string",
        allowedValues: [],
        allowedValuesSource: "model-discovery",
        allowsCustomValue: true,
      },
    );
  });

  it.effect("uses registry rules for model capability and context-window options", () =>
    Effect.gen(function* () {
      const descriptor: ProviderModelDescriptor = {
        slug: "cursor-model",
        name: "Cursor model",
        supportedReasoningEfforts: [{ value: "low", label: "Low" }],
        supportsFastMode: true,
        supportsThinkingToggle: true,
        contextWindowOptions: [{ value: "wide", label: "Wide" }],
      };
      const capabilityDiscovery = {
        listModels: () => Effect.succeed({ source: "test", models: [descriptor] }),
      } as unknown as ProviderDiscoveryServiceShape;
      const accepted = {
        provider: "cursor" as const,
        model: descriptor.slug,
        options: {
          reasoningEffort: "low",
          fastMode: true,
          thinking: true,
          contextWindow: "wide",
        },
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({ target: accepted, discovery: capabilityDiscovery }),
        accepted,
      );

      for (const options of [
        { fastMode: true },
        { thinking: true },
        { contextWindow: "invented" },
      ] as const) {
        const unavailableDescriptor = {
          ...descriptor,
          supportsFastMode: false,
          supportsThinkingToggle: false,
          contextWindowOptions: [],
        };
        const unavailableDiscovery = {
          listModels: () => Effect.succeed({ source: "test", models: [unavailableDescriptor] }),
        } as unknown as ProviderDiscoveryServiceShape;
        const result = yield* resolveAgentGatewayTarget({
          target: { provider: "cursor", model: descriptor.slug, options },
          discovery: unavailableDiscovery,
        }).pipe(
          Effect.map(() => ({ code: "unexpected-success" })),
          Effect.catch((error) => Effect.succeed(error)),
        );
        assert.equal(result.code, "model_option_unavailable");
      }
    }),
  );

  it.effect("enforces a discovered agent allowlist while permitting undiscovered agent names", () =>
    Effect.gen(function* () {
      const descriptor: ProviderModelDescriptor = {
        ...makeVariantDescriptor("opencode-model"),
        optionDescriptors: [
          ...(makeVariantDescriptor("opencode-model").optionDescriptors ?? []),
          {
            id: "agent",
            label: "Agent",
            type: "select",
            options: [
              { id: "build", label: "Build" },
              { id: "plan", label: "Plan" },
            ],
          },
        ],
      };
      const restrictedDiscovery = {
        listModels: () => Effect.succeed({ source: "test", models: [descriptor] }),
      } as unknown as ProviderDiscoveryServiceShape;
      const restrictedGuidance = agentGatewayTargetOptionGuidance({
        provider: "opencode",
        defaultModel: descriptor.slug,
        enabled: true,
        available: true,
        models: [descriptor],
      });
      assert.deepInclude(
        restrictedGuidance.optionsByModel[descriptor.slug]?.find(
          (option) => option.key === "agent",
        ),
        { allowedValues: ["build", "plan"], allowsCustomValue: false },
      );

      const accepted = {
        provider: "opencode" as const,
        model: descriptor.slug,
        options: { agent: "build" },
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({ target: accepted, discovery: restrictedDiscovery }),
        accepted,
      );

      const rejected = yield* resolveAgentGatewayTarget({
        target: { ...accepted, options: { agent: "invented" } },
        discovery: restrictedDiscovery,
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(rejected.code, "model_option_unavailable");

      const unrestrictedDiscovery = {
        listModels: () =>
          Effect.succeed({ source: "test", models: [makeVariantDescriptor("opencode-model")] }),
      } as unknown as ProviderDiscoveryServiceShape;
      const unrestrictedGuidance = agentGatewayTargetOptionGuidance({
        provider: "opencode",
        defaultModel: "opencode-model",
        enabled: true,
        available: true,
        models: [makeVariantDescriptor("opencode-model")],
      });
      assert.deepInclude(
        unrestrictedGuidance.providerOptions.find((option) => option.key === "agent"),
        { allowedValues: [], allowsCustomValue: true },
      );
      const custom = { ...accepted, options: { agent: "custom-agent" } };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({ target: custom, discovery: unrestrictedDiscovery }),
        custom,
      );
    }),
  );

  it.effect("fails closed before discovery when Synara disables a provider", () =>
    Effect.gen(function* () {
      let discoveryCalls = 0;
      const trackedDiscovery = {
        listModels: () => {
          discoveryCalls += 1;
          return Effect.succeed({ models: [], source: "test" });
        },
      } as unknown as ProviderDiscoveryServiceShape;
      const result = yield* resolveAgentGatewayTarget({
        target: { provider: "codex", model: "gpt-5.5" },
        discovery: trackedDiscovery,
        availability: { enabled: false },
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(result.code, "provider_unavailable");
      assert.equal(discoveryCalls, 0);
    }),
  );

  it.effect("validates and discovers an explicit provider instance", () =>
    Effect.gen(function* () {
      let discoveredInput: { provider: string; instanceId?: string } | undefined;
      const instanceDiscovery = {
        listModels: (input: { provider: string; instanceId?: string }) => {
          discoveredInput = input;
          return Effect.succeed({
            models: [{ slug: "gpt-5.5-work", name: "GPT-5.5 Work" }],
            source: "test",
          });
        },
      } as unknown as ProviderDiscoveryServiceShape;
      const target = {
        provider: "codex" as const,
        instanceId: "codex_work",
        model: "gpt-5.5-work",
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target,
          discovery: instanceDiscovery,
          availability: {
            enabled: true,
            available: true,
            authStatus: "authenticated",
            instances: [
              {
                instanceId: "codex",
                displayName: "Codex",
                isDefault: true,
                enabled: true,
                available: true,
                authStatus: "authenticated",
              },
              {
                instanceId: "codex_work",
                displayName: "Work Codex",
                isDefault: false,
                enabled: true,
                available: true,
                authStatus: "authenticated",
              },
            ],
          },
        }),
        target,
      );
      assert.deepEqual(discoveredInput, { provider: "codex", instanceId: "codex_work" });
    }),
  );

  it.effect("rejects unknown, cross-driver, and disabled instances before discovery", () =>
    Effect.gen(function* () {
      let discoveryCalls = 0;
      const trackedDiscovery = {
        listModels: () => {
          discoveryCalls += 1;
          return Effect.succeed({ models: [], source: "test" });
        },
      } as unknown as ProviderDiscoveryServiceShape;
      const availability = {
        enabled: true,
        instances: [
          {
            instanceId: "codex",
            displayName: "Codex",
            isDefault: true,
            enabled: true,
          },
          {
            instanceId: "codex_disabled",
            displayName: "Disabled Codex",
            isDefault: false,
            enabled: false,
          },
        ],
      };
      for (const [instanceId, expectedMessage] of [
        ["claude_work", "not configured"],
        ["codex_disabled", "disabled"],
      ] as const) {
        const result = yield* resolveAgentGatewayTarget({
          target: { provider: "codex", instanceId, model: "gpt-5.5" },
          discovery: trackedDiscovery,
          availability,
        }).pipe(
          Effect.map(() => ({ code: "unexpected-success", message: "" })),
          Effect.catch((error) => Effect.succeed(error)),
        );
        assert.equal(result.code, "provider_unavailable");
        assert.include(result.message, expectedMessage);
      }
      assert.equal(discoveryCalls, 0);
    }),
  );

  it.effect("rejects a known unavailable or unauthenticated provider", () =>
    Effect.gen(function* () {
      const result = yield* resolveAgentGatewayTarget({
        target: { provider: "codex", model: "gpt-5.5" },
        discovery,
        availability: {
          enabled: true,
          available: false,
          authStatus: "unauthenticated",
          message: "Codex is not authenticated.",
        },
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(result.code, "provider_unavailable");
      assert.instanceOf(result, AgentGatewayTargetError);
      if (!(result instanceof AgentGatewayTargetError)) return;
      assert.include(result.message, "not authenticated");
    }),
  );

  it.effect("allows only the configured default while model discovery is unavailable", () =>
    Effect.gen(function* () {
      const unavailableDiscovery = {
        listModels: () => Effect.fail(new Error("temporary discovery failure")),
      } as unknown as ProviderDiscoveryServiceShape;
      const defaultTarget = {
        provider: "codex" as const,
        model: DEFAULT_MODEL_BY_PROVIDER.codex,
      };
      assert.deepEqual(
        yield* resolveAgentGatewayTarget({
          target: defaultTarget,
          discovery: unavailableDiscovery,
          availability: { enabled: true, available: true, authStatus: "authenticated" },
        }),
        defaultTarget,
      );

      const customResult = yield* resolveAgentGatewayTarget({
        target: { provider: "codex", model: "gpt-5.6-terra" },
        discovery: unavailableDiscovery,
        availability: { enabled: true, available: true, authStatus: "authenticated" },
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(customResult.code, "model_unavailable");

      const invalidOption = yield* resolveAgentGatewayTarget({
        target: {
          provider: "codex",
          model: DEFAULT_MODEL_BY_PROVIDER.codex,
          options: { reasoningEffort: "invented" },
        },
        discovery: unavailableDiscovery,
        availability: { enabled: true, available: true, authStatus: "authenticated" },
      }).pipe(
        Effect.map(() => ({ code: "unexpected-success" })),
        Effect.catch((error) => Effect.succeed(error)),
      );
      assert.equal(invalidOption.code, "model_option_unavailable");
    }),
  );

  describe("Claude Auto (MOD-21)", () => {
    const seen: string[] = [];
    const fullPool: ClaudeAutoPoolProbe = (instanceId) => {
      seen.push(instanceId);
      return Effect.succeed({ slots: [{ slot: "standard" }], reasons: [] });
    };
    const resolveAuto = (
      target: ModelSelection,
      claudeAutoPool: ClaudeAutoPoolProbe | null = fullPool,
    ) =>
      resolveAgentGatewayTarget({
        target,
        discovery,
        ...(claudeAutoPool ? { claudeAutoPool } : {}),
      }).pipe(
        Effect.map((resolved) => ({ resolved, code: "ok" as const, details: undefined })),
        Effect.catch((error) =>
          Effect.succeed({ resolved: null, code: error.code, details: error.details }),
        ),
      );

    it.effect("claude auto target resolves", () =>
      Effect.gen(function* () {
        seen.length = 0;
        const target: ModelSelection = {
          provider: "claudeAgent",
          instanceId: "claudeAgent_work",
          model: "auto",
          options: { autoCompactWindow: "400k" },
        };
        const result = yield* resolveAuto(target);
        assert.equal(result.code, "ok");
        assert.deepStrictEqual(result.resolved, target);
        assert.deepStrictEqual(seen, ["claudeAgent_work"]);
        // Auto is Claude's sentinel only; other providers still need a discovered slug.
        const codex = yield* resolveAuto({ provider: "codex", model: "auto" });
        assert.equal(codex.code, "model_unavailable");
      }),
    );

    it.effect("auto with explicit effort is rejected", () =>
      Effect.gen(function* () {
        const effort = yield* resolveAuto({
          provider: "claudeAgent",
          model: "auto",
          options: { effort: "high" },
        });
        assert.equal(effort.code, "model_option_unavailable");
        const fast = yield* resolveAuto({
          provider: "claudeAgent",
          model: "auto",
          options: { fastMode: true },
        });
        assert.equal(fast.code, "model_option_unavailable");
        const window = yield* resolveAuto({
          provider: "claudeAgent",
          model: "auto",
          options: { autoCompactWindow: "50k" },
        });
        assert.equal(window.code, "model_option_unavailable");
      }),
    );

    it.effect("auto with empty pool fails without fallback", () =>
      Effect.gen(function* () {
        const empty = yield* resolveAuto({ provider: "claudeAgent", model: "auto" }, () =>
          Effect.succeed({ slots: [], reasons: ["slot-unavailable:standard"] }),
        );
        assert.equal(empty.code, "provider_unavailable");
        assert.deepStrictEqual((empty.details as { reasons: unknown }).reasons, [
          "slot-unavailable:standard",
        ]);
        // A caller without the pool probe fails closed too.
        const unwired = yield* resolveAuto({ provider: "claudeAgent", model: "auto" }, null);
        assert.equal(unwired.code, "provider_unavailable");
      }),
    );

    it("advertises only the window for the auto entry", () => {
      const guidance = agentGatewayTargetOptionGuidance({
        provider: "claudeAgent",
        models: [CLAUDE_AUTO_MODEL_DESCRIPTOR],
        defaultModel: null,
        available: true,
        enabled: true,
      });
      assert.deepStrictEqual(
        guidance.optionsByModel.auto?.map((rule) => rule.key),
        ["autoCompactWindow"],
      );
    });
  });
});

describe("orchestra worker target", () => {
  const failure = <A>(effect: Effect.Effect<A, AgentGatewayTargetError>) =>
    effect.pipe(
      Effect.map(() => ({ code: "unexpected-success", message: "" })),
      Effect.catch((error) => Effect.succeed(error)),
    );

  it.effect("orchestra worker target resolves exactly as selected", () =>
    Effect.gen(function* () {
      const worker: ModelSelection = {
        provider: "codex",
        model: "gpt-5.6-terra",
        options: { reasoningEffort: "high" },
      };
      const result = yield* resolveOrchestraWorkerTarget({
        thread: { orchestraWorker: worker, runtimeMode: "approval-required" },
        discovery,
      });
      assert.deepEqual(result, worker);

      const off = yield* failure(
        resolveOrchestraWorkerTarget({
          thread: { orchestraWorker: null, runtimeMode: "full-access" },
          discovery,
        }),
      );
      assert.equal(off.code, "orchestra_off");
      assert.equal(off.message, "Orchestra mode is off for this thread.");
    }),
  );

  it.effect("an unavailable worker model fails without fallback", () =>
    Effect.gen(function* () {
      const removed = yield* failure(
        resolveOrchestraWorkerTarget({
          thread: {
            orchestraWorker: { provider: "codex", model: "gpt-removed" },
            runtimeMode: "full-access",
          },
          discovery,
        }),
      );
      assert.equal(removed.code, "model_unavailable");
      assert.include(removed.message, "do not delegate to a different provider or model");

      const signedOut = yield* failure(
        resolveOrchestraWorkerTarget({
          thread: {
            orchestraWorker: { provider: "codex", model: "gpt-5.6-terra" },
            runtimeMode: "full-access",
          },
          discovery,
          availability: { enabled: true, authStatus: "unauthenticated" },
        }),
      );
      assert.equal(signedOut.code, "provider_unavailable");
    }),
  );

  it.effect("antigravity worker under approval-required is refused", () =>
    Effect.gen(function* () {
      const worker: ModelSelection = {
        provider: "antigravity",
        model: DEFAULT_MODEL_BY_PROVIDER.antigravity,
      };
      for (const runtimeMode of ["approval-required", "auto"] as const) {
        const refused = yield* failure(
          resolveOrchestraWorkerTarget({
            thread: { orchestraWorker: worker, runtimeMode },
            discovery,
          }),
        );
        assert.equal(refused.code, "orchestra_worker_refused");
        assert.include(refused.message, "Full access");
      }
    }),
  );
});
