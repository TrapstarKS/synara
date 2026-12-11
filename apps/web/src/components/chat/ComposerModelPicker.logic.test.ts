import { describe, expect, it } from "vitest";
import {
  MODEL_OPTIONS_BY_PROVIDER,
  type ModelSlug,
  type OrchestrationThreadActivity,
  type ProviderKind,
} from "@synara/contracts";

import {
  normalizeStarredModels,
  starredModelKey,
  toggleStarredModel,
  unstarModel,
  type StarredModel,
} from "~/lib/starredModels";
import {
  buildProviderTabRows,
  buildStarredModelOptionsPatch,
  buildStarredTabRows,
  composerAutoRoutedModelLabel,
  composerModelDisplayName,
  composerAutoRoutedEffort,
  deriveLastAutoRoute,
  disableIncompatibleWorkerRows,
  formatStarredTraitsLabel,
  modelPickerShortcutRowIndex,
  orchestraWorkerTargetIssue,
  resolveStarredTraits,
} from "./ComposerModelPicker.logic";
import { getComposerTraitSelection } from "./composerTraits";
import { type ProviderModelOption, withoutUnavailableClaudeAuto } from "../../providerModelOptions";

const CODEX_HIGH_FAST: StarredModel = {
  provider: "codex",
  model: "gpt-5.5",
  effort: "high",
  fastMode: true,
  thinking: null,
};

const EMPTY_MODEL_OPTIONS: Record<ProviderKind, ReadonlyArray<ProviderModelOption>> = {
  chatgpt: [],
  codex: [],
  claudeAgent: [],
  cursor: [],
  devin: [],
  antigravity: [],
  grok: [],
  droid: [],
  opencode: [],
  pi: [],
  omp: [],
};

describe("starred model presets", () => {
  it.each([
    { options: [], expectedModel: null },
    { options: [{ slug: "gpt-5.6-sol", name: "GPT-5.6 Sol" }], expectedModel: null },
    { options: [{ slug: "gpt-5.5", name: "GPT-5.5" }], expectedModel: "gpt-5.5" },
  ])("only enables presets present in the current catalog: %j", ({ options, expectedModel }) => {
    const [row] = buildStarredTabRows({
      starredModels: [CODEX_HIGH_FAST],
      modelOptionsFor: (provider) => ({ ...EMPTY_MODEL_OPTIONS, codex: options })[provider],
      query: "",
      current: { ...CODEX_HIGH_FAST, instanceId: "codex" },
      effortLevelsFor: () => [],
    });

    expect(row?.selectableModel).toBe(expectedModel);
    expect(row?.selected).toBe(expectedModel !== null);
    expect(row?.preset).toBe(CODEX_HIGH_FAST);
    if (expectedModel === null) expect(row?.detail).toBe("Unavailable");
  });

  it("snapshots the traits currently resolved for a model", () => {
    const selection = getComposerTraitSelection("codex", "gpt-5.5", "", {
      reasoningEffort: "high",
      fastMode: true,
    });
    expect(resolveStarredTraits(selection)).toEqual({
      effort: "high",
      fastMode: true,
      thinking: null,
    });
  });

  it("round-trips a preset back into a provider option patch", () => {
    const selection = getComposerTraitSelection("codex", "gpt-5.5", "", undefined);
    expect(
      buildStarredModelOptionsPatch({ provider: "codex", selection, starred: CODEX_HIGH_FAST }),
    ).toEqual({ reasoningEffort: "high", fastMode: true });
  });

  it("skips traits the target model does not expose", () => {
    const selection = getComposerTraitSelection("codex", "gpt-5.5", "", undefined);
    expect(
      buildStarredModelOptionsPatch({
        provider: "codex",
        selection,
        starred: { effort: "not-a-level", fastMode: null, thinking: false },
      }),
    ).toEqual({});
  });

  it("labels a preset through the model's effort ladder", () => {
    const { effortLevels } = getComposerTraitSelection("codex", "gpt-5.5", "", undefined);
    expect(formatStarredTraitsLabel(CODEX_HIGH_FAST, effortLevels)).toBe("High · Fast");
    expect(
      formatStarredTraitsLabel({ effort: null, fastMode: null, thinking: null }, effortLevels),
    ).toBe("");
  });

  it("keeps one star per model + traits combination", () => {
    const lowEffort = { ...CODEX_HIGH_FAST, effort: "low" };
    const both = toggleStarredModel(toggleStarredModel([], CODEX_HIGH_FAST), lowEffort);
    expect(both.map(starredModelKey)).toEqual([
      starredModelKey(CODEX_HIGH_FAST),
      starredModelKey(lowEffort),
    ]);
    expect(toggleStarredModel(both, CODEX_HIGH_FAST)).toEqual([lowEffort]);
  });

  it("unstars every preset of a model and keeps the provider's other models", () => {
    const lowEffort = { ...CODEX_HIGH_FAST, effort: "low" };
    const otherModel = { ...CODEX_HIGH_FAST, model: "gpt-5.4" };
    expect(unstarModel([CODEX_HIGH_FAST, otherModel, lowEffort], CODEX_HIGH_FAST)).toEqual([
      otherModel,
    ]);
  });

  it("drops stored entries for unknown providers and duplicates", () => {
    expect(
      normalizeStarredModels([
        CODEX_HIGH_FAST,
        CODEX_HIGH_FAST,
        { ...CODEX_HIGH_FAST, provider: "retired-provider" },
      ]),
    ).toEqual([CODEX_HIGH_FAST]);
  });
});

describe("account-scoped starred presets", () => {
  const WORK_HIGH_FAST: StarredModel = { ...CODEX_HIGH_FAST, instanceId: "codex_work" };

  it("stars the same model and traits separately per account", () => {
    const both = toggleStarredModel(toggleStarredModel([], CODEX_HIGH_FAST), WORK_HIGH_FAST);
    expect(both).toEqual([CODEX_HIGH_FAST, WORK_HIGH_FAST]);
    expect(unstarModel(both, WORK_HIGH_FAST)).toEqual([CODEX_HIGH_FAST]);
  });

  it("stores the default account implicitly so older presets keep their meaning", () => {
    expect(normalizeStarredModels([{ ...CODEX_HIGH_FAST, instanceId: "codex" }])).toEqual([
      CODEX_HIGH_FAST,
    ]);
    expect(starredModelKey({ ...CODEX_HIGH_FAST, instanceId: "codex" })).toBe(
      starredModelKey(CODEX_HIGH_FAST),
    );
  });

  it("builds starred rows from each account's catalog and labels non-default accounts", () => {
    const rows = buildStarredTabRows({
      starredModels: [CODEX_HIGH_FAST, WORK_HIGH_FAST],
      modelOptionsFor: (_provider, instanceId) =>
        instanceId === "codex_work"
          ? [{ slug: "gpt-5.5", name: "GPT-5.5 (work)" }]
          : [{ slug: "gpt-5.5", name: "GPT-5.5" }],
      accountLabelFor: (instanceId) => (instanceId === "codex_work" ? "Work" : undefined),
      query: "",
      current: {
        provider: "codex",
        instanceId: "codex_work",
        model: "gpt-5.5",
        effort: "high",
        fastMode: true,
        thinking: null,
      },
      effortLevelsFor: () => [],
    });

    expect(rows.map((row) => [row.instanceId, row.name, row.selected])).toEqual([
      [undefined, "GPT-5.5", false],
      ["codex_work", "GPT-5.5 (work)", true],
    ]);
    expect(rows[1]?.detail?.startsWith("Work")).toBe(true);
  });
});

describe("OMP picker rows", () => {
  it("does not reinterpret another provider's opaque role: model id", () => {
    const customOption = { slug: "role:custom", name: "Private Model", isCustom: true };
    expect(
      buildProviderTabRows({
        provider: "pi",
        instanceId: "pi_work",
        options: [customOption],
        query: "",
        selectedModel: "role:custom",
      })[0],
    ).toMatchObject({
      provider: "pi",
      instanceId: "pi_work",
      model: "role:custom",
      selectableModel: "role:custom",
      selected: true,
    });
  });

  it("lists the catalog Claude Auto row first only when the pool is available", () => {
    const rowsFor = (autoAvailable: boolean | undefined) =>
      buildProviderTabRows({
        provider: "claudeAgent",
        options: withoutUnavailableClaudeAuto(
          "claudeAgent",
          MODEL_OPTIONS_BY_PROVIDER.claudeAgent,
          autoAvailable === undefined ? undefined : { autoAvailable },
        ),
        query: "",
        selectedModel: null,
      });
    expect(rowsFor(true)[0]).toMatchObject({
      model: "auto",
      selectableModel: "auto",
      name: "Auto",
    });
    expect(rowsFor(false).some((row) => row.model === "auto")).toBe(false);
    expect(rowsFor(undefined).some((row) => row.model === "auto")).toBe(false);
  });

  it("selects the concrete catalog model on its own account without carrying role metadata", () => {
    const legacyOption = {
      slug: "upstream/catalog-model",
      name: "Catalog Model",
      upstreamProviderId: "upstream",
      upstreamProviderName: "Upstream",
      role: { name: "smol", model: "different/model", thinkingLevel: "high" },
    };
    expect(
      buildProviderTabRows({
        provider: "omp",
        instanceId: "omp_work",
        options: [legacyOption],
        query: "",
        selectedModel: "role:smol",
      }),
    ).toEqual([
      {
        key: "omp_work:upstream/catalog-model",
        provider: "omp",
        instanceId: "omp_work",
        model: "upstream/catalog-model",
        selectableModel: "upstream/catalog-model",
        name: "Catalog Model",
        detail: null,
        selected: false,
        groupLabel: "Upstream",
        preset: null,
      },
    ]);
  });

  it("marks stale starred role keys unavailable rather than ranking a replacement", () => {
    const role = {
      ...CODEX_HIGH_FAST,
      provider: "omp" as const,
      model: "role:smol",
      instanceId: "omp_work",
    };
    const customPlaceholder = { slug: "role:smol", name: "Role Smol", isCustom: true };
    const rows = buildStarredTabRows({
      starredModels: [role],
      modelOptionsFor: () => [
        customPlaceholder,
        { slug: "upstream/catalog-model", name: "Catalog Model" },
      ],
      query: "",
      current: { ...role, instanceId: "omp_work" },
      effortLevelsFor: () => [],
    });
    expect(rows[0]).toMatchObject({
      provider: "omp",
      instanceId: "omp_work",
      model: "role:smol",
      selectableModel: null,
      detail: "Unavailable",
      selected: false,
    });
    expect(
      buildProviderTabRows({
        provider: "omp",
        options: [customPlaceholder],
        query: "",
        selectedModel: "role:smol",
      })[0]?.selectableModel,
    ).toBeNull();
  });
});

describe("modelPickerShortcutRowIndex", () => {
  const base = { metaKey: false, ctrlKey: false, altKey: false, shiftKey: false };

  it("maps mod+digit to a zero-based row", () => {
    expect(modelPickerShortcutRowIndex({ ...base, key: "1", metaKey: true })).toBe(0);
    expect(modelPickerShortcutRowIndex({ ...base, key: "9", ctrlKey: true })).toBe(8);
  });

  it("ignores bare digits and other chords", () => {
    expect(modelPickerShortcutRowIndex({ ...base, key: "1" })).toBeNull();
    expect(modelPickerShortcutRowIndex({ ...base, key: "0", metaKey: true })).toBeNull();
    expect(
      modelPickerShortcutRowIndex({ ...base, key: "2", metaKey: true, altKey: true }),
    ).toBeNull();
  });
});

describe("composerModelDisplayName", () => {
  it("drops the family prefix the provider icon already shows", () => {
    expect(composerModelDisplayName("claudeAgent", "Claude Opus 5")).toBe("Opus 5");
    expect(composerModelDisplayName("codex", "GPT-6 Astra")).toBe("6 Astra");
    expect(composerModelDisplayName("codex", "GPT-5.3-Codex")).toBe("5.3-Codex");
  });

  it("keeps names without the prefix, bare family names, and gateway models", () => {
    expect(composerModelDisplayName("codex", "codex-mini-latest")).toBe("codex-mini-latest");
    expect(composerModelDisplayName("claudeAgent", "Claude")).toBe("Claude");
    expect(composerModelDisplayName("cursor", "Claude 4 Sonnet")).toBe("Claude 4 Sonnet");
    expect(composerModelDisplayName("opencode", "GPT-5")).toBe("GPT-5");
  });
});

describe("Claude Auto trigger label", () => {
  const routed = (id: string, model: string, role = "main") =>
    ({
      id,
      kind: "model.auto-routed",
      tone: "info",
      summary: "Auto",
      turnId: null,
      createdAt: "2026-12-09T00:00:00.000Z",
      payload: {
        slot: "standard",
        model,
        effort: "medium",
        autoCompactWindow: "auto",
        reasons: ["R1"],
        source: "rules",
        confidence: 1,
        role,
        usage: { fresh: true },
      },
    }) as unknown as OrchestrationThreadActivity;

  it("reads the last route of the thread's own turn, skipping subagent routes", () => {
    expect(deriveLastAutoRoute([])).toBeNull();
    expect(
      deriveLastAutoRoute([
        routed("a", "claude-sonnet-5"),
        routed("b", "claude-opus-5-5"),
        routed("c", "claude-haiku-5-5", "subagent"),
      ]),
    ).toEqual({ model: "claude-opus-5-5", effort: "medium" });
  });

  it("names the routed effort only while Claude Auto is selected", () => {
    const base = { provider: "claudeAgent", model: "auto", autoRoutedEffort: "high" } as const;
    expect(composerAutoRoutedEffort(base)).toBe("high");
    expect(composerAutoRoutedEffort({ ...base, autoRoutedEffort: null })).toBeNull();
    expect(composerAutoRoutedEffort({ ...base, model: "claude-opus-5-5" })).toBeNull();
    expect(composerAutoRoutedEffort({ ...base, provider: "codex" })).toBeNull();
  });

  it("appends the routed model only while Claude Auto is selected", () => {
    const base = { provider: "claudeAgent", model: "auto", label: "Auto" } as const;
    expect(composerAutoRoutedModelLabel({ ...base, autoRoutedModel: "claude-opus-4-7" })).toBe(
      "Auto · Opus 4.7",
    );
    expect(composerAutoRoutedModelLabel({ ...base, autoRoutedModel: null })).toBe("Auto");
    expect(
      composerAutoRoutedModelLabel({
        ...base,
        model: "claude-opus-4-7",
        label: "Opus 4.7",
        autoRoutedModel: "claude-sonnet-5",
      }),
    ).toBe("Opus 4.7");
  });
});

describe("Orchestra worker targets", () => {
  const row = (provider: ProviderKind) => ({
    key: provider,
    provider,
    model: "m",
    selectableModel: "m" as ModelSlug,
    name: "M",
    detail: null,
    selected: true,
    groupLabel: null,
    preset: null,
  });

  it("disables only targets the orchestrator's mode cannot run, with the reason", () => {
    const rows = disableIncompatibleWorkerRows([row("codex"), row("antigravity")], (provider) =>
      orchestraWorkerTargetIssue("approval-required", provider),
    );
    expect(rows[0]).toEqual(row("codex"));
    expect(rows[1]).toMatchObject({
      selectableModel: null,
      selected: false,
      detail: "Needs Full access",
    });
  });

  it("accepts every target under a full-access orchestrator", () => {
    expect(orchestraWorkerTargetIssue("full-access", "antigravity")).toBeNull();
    expect(orchestraWorkerTargetIssue("auto", "cursor")).toBe("Not available in this access mode");
  });
});
