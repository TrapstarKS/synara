// FILE: DecisionsSettingsPanel.tsx
// Purpose: Settings › Decisions: the owner's list of decision resolvers, the form that
//          registers or edits one, and the "Test" action (DEC-18).
// Layer: Settings UI components
//
// Secrets only go in. The key field is a password input that is never filled from the
// server (a resolver carries only its last four characters), and the custom-http signing
// secret the server generates appears once, from the create that made it.

import {
  ProjectId,
  ThreadId,
  type DecisionResolverConfig,
  type DecisionResolverKind,
  type DecisionResolverMonthUsage,
  type DecisionResolverRole,
  type DecisionResolverView,
  type DecisionsSaveResolverInput,
} from "@synara/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { Button } from "~/components/ui/button";
import { DisclosureRegion } from "~/components/ui/DisclosureRegion";
import { Input } from "~/components/ui/input";
import { SelectItem } from "~/components/ui/select";
import { Switch } from "~/components/ui/switch";
import { toastManager } from "~/components/ui/toast";
import { useAppSettings } from "~/appSettings";
import { copyTextToClipboard } from "~/hooks/useCopyToClipboard";
import { t as translate, useTranslation } from "~/i18n";
import {
  checkDecisionResolverMutationOptions,
  decisionResolversQueryOptions,
  removeDecisionResolverMutationOptions,
  saveDecisionResolverMutationOptions,
} from "~/lib/serverReactQuery";
import { cn } from "~/lib/utils";
import { ensureNativeApi } from "~/nativeApi";
import { SettingsSegmentedControl, SettingsSelectControl } from "./SettingControls";
import { SettingsListRow, SettingsRow, SettingsSection } from "./SettingsPanelPrimitives";

const PROJECTS_QUERY_KEY = ["orchestration", "decisionResolverProjects"] as const;
const MIN_KEY_CHARS = 8;
const NANO_USD = 1_000_000_000;

/** The type picker adds Clef, a preset of the Jev kind on Experiential Labs' gateway. */
type ResolverChoice = DecisionResolverKind | "clef";
type JevVia = Extract<DecisionResolverConfig, { kind: "jev" }>["via"];
type OpenAiApi = NonNullable<Extract<DecisionResolverConfig, { kind: "openai" }>["api"]>;

const CLEF_MODEL = "clef";
const JEV_MODEL = "jev-latest";
const OPENAI_DECISIONS_MODEL = "gpt-6-luna";
/** The default model of each provider; switching provider swaps only a default, never a typed id. */
const JEV_DEFAULT_MODELS: Record<JevVia, string> = {
  typesafe: JEV_MODEL,
  experiential: JEV_MODEL,
  openrouter: `~typesafe/${JEV_MODEL}`,
};

const KIND_OPTIONS: ReadonlyArray<{ value: ResolverChoice; label: string }> = [
  { value: "jev", label: "settings:decisions_kind_jev" },
  { value: "clef", label: "settings:decisions_kind_clef" },
  { value: "openai", label: "settings:decisions_kind_openai" },
  { value: "custom-http", label: "settings:decisions_kind_customHttp" },
  { value: "rule", label: "settings:decisions_kind_rule" },
  { value: "human", label: "settings:decisions_kind_human" },
];
const ROLE_OPTIONS: ReadonlyArray<{ value: DecisionResolverRole; label: string }> = [
  { value: "coordinator", label: "settings:decisions_role_coordinator" },
  { value: "worker", label: "settings:decisions_role_worker" },
  { value: "solo", label: "settings:decisions_role_solo" },
];
const VIA_OPTIONS = [
  { value: "typesafe", label: "settings:decisions_via_typesafe" },
  { value: "openrouter", label: "settings:decisions_via_openrouter" },
  { value: "experiential", label: "settings:decisions_via_experiential" },
] as const;
const OPENAI_API_OPTIONS = [
  { value: "decisions", label: "settings:decisions_api_decisions" },
  { value: "responses", label: "settings:decisions_api_responses" },
] as const;
const SEED_MODE_OPTIONS = [
  { value: "random", label: "settings:decisions_seed_random" },
  { value: "fixed", label: "settings:decisions_seed_fixed" },
] as const;

const STATE_LABELS: Record<DecisionResolverView["state"], string> = {
  unchecked: "settings:decisions_state_unchecked",
  ready: "settings:decisions_state_ready",
  invalid: "settings:decisions_state_invalid",
};

const kindLabel = (kind: ResolverChoice) =>
  KIND_OPTIONS.find((option) => option.value === kind)?.label ?? kind;
/** What the type picker and the list show: Clef is a Jev resolver on Experiential. */
const choiceOf = (
  kind: DecisionResolverKind,
  via: JevVia | undefined,
  model: string | undefined,
): ResolverChoice =>
  kind === "jev" && via === "experiential" && model?.trim() === CLEF_MODEL ? "clef" : kind;
const takesKey = (kind: DecisionResolverKind) => kind === "jev" || kind === "openai";

function errorDescription(error: unknown): string | undefined {
  return error instanceof Error ? error.message : undefined;
}

/** Form fields as typed text; `buildConfig` turns them into a resolver configuration. */
interface ResolverDraft {
  name: string;
  kind: DecisionResolverKind;
  via: JevVia;
  /** Absent on resolvers saved before the Decisions API: those use the Responses API. */
  api: OpenAiApi;
  model: string;
  priceInput: string;
  priceOutput: string;
  baseUrl: string;
  url: string;
  seedMode: "random" | "fixed";
  seed: string;
  forwardAgentesChat: boolean;
  /** Human kind: project id → the thread that shows a bot decision's card (DEC-21). */
  botCardThreads: ReadonlyMap<string, string>;
  key: string;
  roles: ReadonlySet<DecisionResolverRole>;
  bots: boolean;
  enabled: boolean;
  monthlyCap: string;
}

function draftFor(resolver: DecisionResolverView | null): ResolverDraft {
  const config = resolver?.config;
  return {
    name: resolver?.name ?? "",
    kind: resolver?.kind ?? "jev",
    via: config?.kind === "jev" ? config.via : "typesafe",
    api: config?.kind === "openai" ? (config.api ?? "responses") : "decisions",
    model:
      config?.kind === "jev" || config?.kind === "openai"
        ? config.model
        : resolver === null
          ? JEV_MODEL
          : "",
    priceInput: config?.kind === "openai" ? String(config.pricePerMInput) : "",
    priceOutput: config?.kind === "openai" ? String(config.pricePerMOutput) : "",
    baseUrl: config?.kind === "openai" ? (config.baseUrl ?? "") : "",
    url: config?.kind === "custom-http" ? config.url : "",
    seedMode: config?.kind === "rule" ? config.seedMode : "random",
    seed: config?.kind === "rule" ? (config.seed ?? "") : "",
    forwardAgentesChat: config?.kind === "human" && config.forward === "agentes-chat",
    botCardThreads: new Map(
      config?.kind === "human"
        ? (config.botCardThreads ?? []).map((entry) => [entry.projectId, entry.threadId])
        : [],
    ),
    // Never rehydrated: the server keeps the key and returns only its last four characters.
    key: "",
    roles: new Set(resolver?.grant.roles ?? ROLE_OPTIONS.map((option) => option.value)),
    bots: resolver?.grant.bots === "bound",
    enabled: resolver?.enabled ?? true,
    monthlyCap: resolver?.monthlyCapUsd === undefined ? "" : String(resolver.monthlyCapUsd),
  };
}

const viewChoice = (resolver: DecisionResolverView): ResolverChoice =>
  resolver.config.kind === "jev"
    ? choiceOf("jev", resolver.config.via, resolver.config.model)
    : resolver.kind;

/** The fields a type choice prefills: the endpoint, model and prices its provider documents. */
function presetFor(choice: ResolverChoice, draft: ResolverDraft): Partial<ResolverDraft> {
  switch (choice) {
    case "clef":
      return {
        kind: "jev",
        via: "experiential",
        model: CLEF_MODEL,
        name: draft.name.trim() ? draft.name : "Clef",
        key: "",
      };
    case "jev":
      return { kind: "jev", via: "typesafe", model: JEV_MODEL, key: "" };
    case "openai":
      return {
        kind: "openai",
        api: "decisions",
        model: OPENAI_DECISIONS_MODEL,
        priceInput: "0.1",
        priceOutput: "0",
        key: "",
      };
    default:
      return { kind: choice, key: "" };
  }
}

const nonNegative = (value: string): number | null => {
  if (value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
};

/** The configuration the draft describes, or null while a required field is missing. */
export function buildDecisionResolverConfig(draft: ResolverDraft): DecisionResolverConfig | null {
  switch (draft.kind) {
    case "jev":
      return draft.model.trim() ? { kind: "jev", via: draft.via, model: draft.model.trim() } : null;
    case "openai": {
      const input = nonNegative(draft.priceInput);
      const output = nonNegative(draft.priceOutput);
      if (!draft.model.trim() || input === null || output === null) return null;
      return {
        kind: "openai",
        // Omitted for the Responses API, so a resolver saved before this field is unchanged.
        ...(draft.api === "decisions" ? { api: "decisions" as const } : {}),
        model: draft.model.trim(),
        pricePerMInput: input,
        pricePerMOutput: output,
        ...(draft.baseUrl.trim() ? { baseUrl: draft.baseUrl.trim() } : {}),
      };
    }
    case "custom-http":
      return draft.url.trim() ? { kind: "custom-http", url: draft.url.trim() } : null;
    case "rule":
      if (draft.seedMode === "fixed" && !draft.seed.trim()) return null;
      return {
        kind: "rule",
        seedMode: draft.seedMode,
        ...(draft.seedMode === "fixed" ? { seed: draft.seed.trim() } : {}),
      };
    case "human": {
      const botCardThreads = [...draft.botCardThreads].map(([projectId, threadId]) => ({
        projectId: ProjectId.makeUnsafe(projectId),
        threadId: ThreadId.makeUnsafe(threadId),
      }));
      return {
        kind: "human",
        ...(draft.forwardAgentesChat ? { forward: "agentes-chat" as const } : {}),
        ...(botCardThreads.length > 0 ? { botCardThreads } : {}),
      };
    }
  }
}

function formatUsd(nanoUsd: number, locale: string): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    maximumFractionDigits: nanoUsd > 0 && nanoUsd < 10_000_000 ? 4 : 2,
  }).format(nanoUsd / NANO_USD);
}

function copySecret(value: string): void {
  void copyTextToClipboard(value).then(
    () =>
      toastManager.add({ type: "success", title: translate("settings:decisions_secretCopied") }),
    (error: unknown) =>
      toastManager.add({
        type: "error",
        title: translate("settings:couldNotCopy"),
        description: errorDescription(error) ?? translate("git:clipboardAccessFailed"),
      }),
  );
}

function StatusDot({ state }: { state: DecisionResolverView["state"] }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "size-2 shrink-0 rounded-full",
        state === "ready"
          ? "bg-green-500"
          : state === "invalid"
            ? "bg-destructive"
            : "bg-amber-500",
      )}
    />
  );
}

function CheckboxTile(props: { label: string; checked: boolean; onToggle: () => void }) {
  return (
    <label
      className={cn(
        "flex cursor-pointer items-center justify-between gap-3 rounded-lg border px-3 py-2 text-ui leading-snug transition-colors",
        props.checked ? "border-foreground/30 bg-muted/70" : "border-border/70",
      )}
    >
      <span className="min-w-0 truncate">{props.label}</span>
      <input type="checkbox" checked={props.checked} onChange={props.onToggle} />
    </label>
  );
}

function toggled<T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> {
  const next = new Set(set);
  if (next.has(value)) next.delete(value);
  else next.add(value);
  return next;
}

const NO_CARD_THREAD = "";

function ResolverForm(props: {
  resolver: DecisionResolverView | null;
  projects: ReadonlyArray<{ id: string; title: string }>;
  /** Unarchived threads per project, for the bot card thread (DEC-21). */
  threadsByProject: ReadonlyMap<string, ReadonlyArray<{ id: string; title: string }>>;
  onSaved: (generatedSecret: { name: string; secret: string } | null) => void;
  onCancel: (() => void) | null;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const editing = props.resolver;
  const [draft, setDraft] = useState<ResolverDraft>(() => draftFor(editing));
  const update = (patch: Partial<ResolverDraft>) =>
    setDraft((current) => ({ ...current, ...patch }));
  const saveMutation = useMutation(saveDecisionResolverMutationOptions({ queryClient }));

  const config = buildDecisionResolverConfig(draft);
  const key = draft.key;
  const keyNeeded = takesKey(draft.kind) && editing === null;
  const keyValid = key === "" ? !keyNeeded : key.trim() === key && key.length >= MIN_KEY_CHARS;
  const cap = nonNegative(draft.monthlyCap);
  const canSave =
    draft.name.trim().length > 0 &&
    config !== null &&
    keyValid &&
    draft.roles.size > 0 &&
    (draft.monthlyCap.trim() === "" || cap !== null) &&
    !saveMutation.isPending;

  const save = () => {
    if (!canSave || config === null) return;
    const grant = {
      roles: [...draft.roles],
      bots: draft.bots ? ("bound" as const) : ("none" as const),
    };
    const configChanged =
      editing === null || JSON.stringify(editing.config) !== JSON.stringify(config);
    const input: DecisionsSaveResolverInput = {
      ...(editing === null ? {} : { resolverId: editing.resolverId }),
      name: draft.name.trim(),
      ...(configChanged ? { config } : {}),
      grant,
      enabled: draft.enabled,
      ...(cap !== null ? { monthlyCapUsd: cap } : editing === null ? {} : { monthlyCapUsd: null }),
      ...(takesKey(draft.kind) && key !== "" ? { secret: key } : {}),
    };
    saveMutation.mutate(input, {
      onSuccess: (result) => {
        setDraft((current) => ({ ...current, key: "" }));
        toastManager.add({ type: "success", title: t("settings:decisions_saved") });
        props.onSaved(
          result.generatedSecret === undefined
            ? null
            : { name: result.resolver.name, secret: result.generatedSecret },
        );
      },
      onError: (error) =>
        toastManager.add({
          type: "error",
          title: t("settings:decisions_saveFailed"),
          description: errorDescription(error),
        }),
    });
  };

  return (
    <SettingsSection
      translateTitle={false}
      title={
        editing === null
          ? t("settings:decisions_addResolver")
          : t("settings:decisions_editResolver", { name: editing.name })
      }
    >
      <SettingsRow
        title="settings:decisions_name"
        description="settings:decisions_nameDescription"
        control={
          <Input
            className="w-full sm:w-64"
            value={draft.name}
            maxLength={80}
            aria-label={t("settings:decisions_name")}
            onChange={(event) => update({ name: event.target.value })}
          />
        }
      />
      <SettingsRow
        title="settings:decisions_kind"
        description={
          editing === null
            ? "settings:decisions_kindDescription"
            : "settings:decisions_kindLockedDescription"
        }
        control={
          <SettingsSelectControl
            value={choiceOf(draft.kind, draft.via, draft.model)}
            disabled={editing !== null}
            ariaLabel={t("settings:decisions_kind")}
            triggerClassName="w-full sm:w-56"
            valueContent={t(kindLabel(choiceOf(draft.kind, draft.via, draft.model)))}
            onValueChange={(value) => {
              const option = KIND_OPTIONS.find((candidate) => candidate.value === value);
              if (option) update(presetFor(option.value, draft));
            }}
          >
            {KIND_OPTIONS.map((option) => (
              <SelectItem hideIndicator key={option.value} value={option.value}>
                {t(option.label)}
              </SelectItem>
            ))}
          </SettingsSelectControl>
        }
      />
      {draft.kind === "jev" ? (
        <SettingsRow
          title="settings:decisions_via"
          description="settings:decisions_viaDescription"
          control={
            <SettingsSegmentedControl
              value={draft.via}
              options={VIA_OPTIONS}
              ariaLabel={t("settings:decisions_via")}
              onValueChange={(via) =>
                update({
                  via,
                  // A default model follows the provider; a model the owner typed stays.
                  ...(Object.values(JEV_DEFAULT_MODELS).includes(draft.model.trim())
                    ? { model: JEV_DEFAULT_MODELS[via] }
                    : {}),
                })
              }
            />
          }
        />
      ) : null}
      {draft.kind === "openai" ? (
        <SettingsRow
          title="settings:decisions_api"
          description="settings:decisions_apiDescription"
          control={
            <SettingsSegmentedControl
              value={draft.api}
              options={OPENAI_API_OPTIONS}
              ariaLabel={t("settings:decisions_api")}
              onValueChange={(api) =>
                update({
                  api,
                  // Decisions serves one model; the Responses API takes any the owner names.
                  ...(api === "decisions" ? { model: OPENAI_DECISIONS_MODEL } : {}),
                })
              }
            />
          }
        />
      ) : null}
      {draft.kind === "jev" || draft.kind === "openai" ? (
        <SettingsRow
          title="settings:decisions_model"
          description="settings:decisions_modelDescription"
          control={
            <Input
              className="w-full sm:w-64"
              value={draft.model}
              maxLength={128}
              placeholder={
                draft.kind === "openai" ? OPENAI_DECISIONS_MODEL : JEV_DEFAULT_MODELS[draft.via]
              }
              aria-label={t("settings:decisions_model")}
              onChange={(event) => update({ model: event.target.value })}
            />
          }
        />
      ) : null}
      {draft.kind === "openai" ? (
        <>
          <SettingsRow
            title="settings:decisions_prices"
            description="settings:decisions_pricesDescription"
            control={
              <div className="flex w-full items-center gap-2 sm:w-64">
                <Input
                  inputMode="decimal"
                  value={draft.priceInput}
                  placeholder={t("settings:decisions_priceInput")}
                  aria-label={t("settings:decisions_priceInput")}
                  onChange={(event) => update({ priceInput: event.target.value })}
                />
                <Input
                  inputMode="decimal"
                  value={draft.priceOutput}
                  placeholder={t("settings:decisions_priceOutput")}
                  aria-label={t("settings:decisions_priceOutput")}
                  onChange={(event) => update({ priceOutput: event.target.value })}
                />
              </div>
            }
          />
          <SettingsRow
            title="settings:decisions_baseUrl"
            description="settings:decisions_baseUrlDescription"
            control={
              <Input
                className="w-full sm:w-64"
                type="url"
                value={draft.baseUrl}
                placeholder="https://api.openai.com/v1"
                aria-label={t("settings:decisions_baseUrl")}
                onChange={(event) => update({ baseUrl: event.target.value })}
              />
            }
          />
        </>
      ) : null}
      {draft.kind === "custom-http" ? (
        <SettingsRow
          title="settings:decisions_url"
          description="settings:decisions_urlDescription"
          control={
            <Input
              className="w-full sm:w-64"
              type="url"
              value={draft.url}
              placeholder="https://"
              aria-label={t("settings:decisions_url")}
              onChange={(event) => update({ url: event.target.value })}
            />
          }
        />
      ) : null}
      {draft.kind === "rule" ? (
        <SettingsRow
          title="settings:decisions_seedMode"
          description="settings:decisions_seedModeDescription"
          control={
            <SettingsSegmentedControl
              value={draft.seedMode}
              options={SEED_MODE_OPTIONS}
              ariaLabel={t("settings:decisions_seedMode")}
              onValueChange={(seedMode) => update({ seedMode })}
            />
          }
        >
          <DisclosureRegion open={draft.seedMode === "fixed"} contentClassName="mt-3">
            <Input
              className="w-full sm:w-64"
              value={draft.seed}
              maxLength={128}
              placeholder={t("settings:decisions_seed")}
              aria-label={t("settings:decisions_seed")}
              onChange={(event) => update({ seed: event.target.value })}
            />
          </DisclosureRegion>
        </SettingsRow>
      ) : null}
      {draft.kind === "human" ? (
        <SettingsRow
          title="settings:decisions_forwardAgentesChat"
          description="settings:decisions_forwardAgentesChatDescription"
          control={
            <Switch
              checked={draft.forwardAgentesChat}
              onCheckedChange={(forwardAgentesChat) => update({ forwardAgentesChat })}
              aria-label={t("settings:decisions_forwardAgentesChat")}
            />
          }
        />
      ) : null}
      {takesKey(draft.kind) ? (
        <SettingsRow
          title="settings:decisions_apiKey"
          description={
            editing === null
              ? "settings:decisions_apiKeyDescription"
              : "settings:decisions_apiKeyKeepDescription"
          }
          status={
            editing?.secretHint
              ? t("settings:decisions_keyHint", { hint: editing.secretHint })
              : undefined
          }
          control={
            <Input
              className="w-full sm:w-64"
              type="password"
              autoComplete="new-password"
              spellCheck={false}
              value={draft.key}
              aria-label={t("settings:decisions_apiKey")}
              aria-invalid={!keyValid && key !== ""}
              onChange={(event) => update({ key: event.target.value })}
            />
          }
        />
      ) : null}
      <SettingsRow
        title="settings:decisions_roles"
        description="settings:decisions_rolesDescription"
      >
        <div className="mt-3 grid gap-2 sm:grid-cols-3">
          {ROLE_OPTIONS.map((role) => (
            <CheckboxTile
              key={role.value}
              label={t(role.label)}
              checked={draft.roles.has(role.value)}
              onToggle={() => update({ roles: toggled(draft.roles, role.value) })}
            />
          ))}
        </div>
      </SettingsRow>
      <SettingsRow
        title="settings:decisions_bots"
        description="settings:decisions_botsDescription"
        control={
          <Switch
            checked={draft.bots}
            onCheckedChange={(bots) => update({ bots })}
            aria-label={t("settings:decisions_bots")}
          />
        }
      />
      {draft.kind === "human" && draft.bots ? (
        <SettingsRow
          title="settings:decisions_botCardThread"
          description="settings:decisions_botCardThreadDescription"
        >
          <div className="mt-3 grid gap-2">
            {props.projects.map((project) => {
              const threads = props.threadsByProject.get(project.id) ?? [];
              const selected = draft.botCardThreads.get(project.id) ?? NO_CARD_THREAD;
              const selectedTitle =
                threads.find((thread) => thread.id === selected)?.title ??
                t("settings:decisions_botCardThreadNone");
              return (
                <div
                  key={project.id}
                  className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <span className="min-w-0 truncate text-ui leading-snug">{project.title}</span>
                  <SettingsSelectControl
                    value={selected}
                    ariaLabel={`${t("settings:decisions_botCardThread")}: ${project.title}`}
                    triggerClassName="w-full sm:w-64"
                    valueContent={selectedTitle}
                    onValueChange={(threadId) => {
                      const next = new Map(draft.botCardThreads);
                      if (threadId === NO_CARD_THREAD) next.delete(project.id);
                      else next.set(project.id, threadId);
                      update({ botCardThreads: next });
                    }}
                  >
                    <SelectItem hideIndicator value={NO_CARD_THREAD}>
                      {t("settings:decisions_botCardThreadNone")}
                    </SelectItem>
                    {threads.map((thread) => (
                      <SelectItem hideIndicator key={thread.id} value={thread.id}>
                        {thread.title}
                      </SelectItem>
                    ))}
                  </SettingsSelectControl>
                </div>
              );
            })}
          </div>
        </SettingsRow>
      ) : null}
      <SettingsRow
        title="settings:decisions_monthlyCap"
        description="settings:decisions_monthlyCapDescription"
        control={
          <Input
            className="w-full sm:w-32"
            inputMode="decimal"
            value={draft.monthlyCap}
            placeholder="USD"
            aria-label={t("settings:decisions_monthlyCap")}
            onChange={(event) => update({ monthlyCap: event.target.value })}
          />
        }
      />
      <SettingsRow
        title="settings:decisions_enabled"
        description="settings:decisions_enabledDescription"
        control={
          <Switch
            checked={draft.enabled}
            onCheckedChange={(enabled) => update({ enabled })}
            aria-label={t("settings:decisions_enabled")}
          />
        }
      />
      <SettingsRow
        title={editing === null ? "settings:decisions_addResolver" : "settings:decisions_save"}
        description="settings:decisions_saveDescription"
        control={
          <div className="flex items-center gap-2">
            {props.onCancel ? (
              <Button size="sm" variant="ghost" onClick={props.onCancel}>
                {t("settings:decisions_cancel")}
              </Button>
            ) : null}
            <Button size="sm" disabled={!canSave} onClick={save}>
              {saveMutation.isPending
                ? t("settings:decisions_saving")
                : t("settings:decisions_save")}
            </Button>
          </div>
        }
      />
    </SettingsSection>
  );
}

function ResolverRow(props: {
  resolver: DecisionResolverView;
  usage: DecisionResolverMonthUsage | undefined;
  /** This is the owner's default resolver (used when nothing names one). */
  isDefault: boolean;
  /** With a single resolver there is nothing to choose between. */
  canChooseDefault: boolean;
  onSetDefault: (resolverId: string) => void;
  onEdit: () => void;
}) {
  const { t, formatLocale } = useTranslation();
  const queryClient = useQueryClient();
  const checkMutation = useMutation(checkDecisionResolverMutationOptions({ queryClient }));
  const removeMutation = useMutation(removeDecisionResolverMutationOptions({ queryClient }));
  const { resolver } = props;
  const spend = formatUsd(props.usage?.costNanoUsd ?? 0, formatLocale);
  const count = props.usage?.count ?? 0;

  const test = () =>
    checkMutation.mutate(
      { resolverId: resolver.resolverId },
      {
        onSuccess: ({ outcome }) =>
          toastManager.add(
            outcome === "ready"
              ? { type: "success", title: t("settings:decisions_testReady") }
              : {
                  type: "error",
                  title:
                    outcome === "invalid"
                      ? t("settings:decisions_testInvalid")
                      : t("settings:decisions_testUnreachable"),
                },
          ),
        onError: (error) =>
          toastManager.add({
            type: "error",
            title: t("settings:decisions_testFailed"),
            description: errorDescription(error),
          }),
      },
    );
  const remove = () =>
    removeMutation.mutate(
      { resolverId: resolver.resolverId },
      {
        onSuccess: () => {
          if (props.isDefault) props.onSetDefault("");
          toastManager.add({ type: "success", title: t("settings:decisions_removed") });
        },
        onError: (error) =>
          toastManager.add({
            type: "error",
            title: t("settings:decisions_removeFailed"),
            description: errorDescription(error),
          }),
      },
    );

  return (
    <SettingsListRow
      align="start"
      title={resolver.name}
      description={
        <div className="space-y-1" data-testid={`decision-resolver-${resolver.resolverId}`}>
          <div className="flex items-center gap-2">
            <StatusDot state={resolver.state} />
            <span>
              {t(kindLabel(viewChoice(resolver)))} · {t(STATE_LABELS[resolver.state])}
              {resolver.enabled ? null : ` · ${t("settings:decisions_disabled")}`}
              {props.isDefault ? ` · ${t("settings:decisions_default")}` : null}
            </span>
          </div>
          {resolver.secretHint ? (
            <div>{t("settings:decisions_keyHint", { hint: resolver.secretHint })}</div>
          ) : null}
          <div>
            {resolver.monthlyCapUsd === undefined
              ? t("settings:decisions_monthSpend", { spend, count })
              : t("settings:decisions_monthSpendCap", {
                  spend,
                  cap: formatUsd(resolver.monthlyCapUsd * NANO_USD, formatLocale),
                  count,
                })}
          </div>
        </div>
      }
      actions={
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={checkMutation.isPending} onClick={test}>
            {checkMutation.isPending
              ? t("settings:decisions_testing")
              : t("settings:decisions_test")}
          </Button>
          {props.isDefault ? (
            <Button size="xs" variant="ghost" onClick={() => props.onSetDefault("")}>
              {t("settings:decisions_clearDefault")}
            </Button>
          ) : props.canChooseDefault && resolver.enabled && resolver.state !== "invalid" ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => props.onSetDefault(resolver.resolverId)}
            >
              {t("settings:decisions_makeDefault")}
            </Button>
          ) : null}
          <Button size="xs" variant="ghost" onClick={props.onEdit}>
            {t("settings:decisions_edit")}
          </Button>
          <Button
            size="xs"
            variant="destructive-outline"
            disabled={removeMutation.isPending}
            onClick={remove}
          >
            {t("settings:decisions_remove")}
          </Button>
        </div>
      }
    />
  );
}

export function DecisionsSettingsPanel(props: { active: boolean }) {
  const { t } = useTranslation();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formEpoch, setFormEpoch] = useState(0);
  const [generated, setGenerated] = useState<{ name: string; secret: string } | null>(null);
  const { settings, updateSettings } = useAppSettings();

  const resolversQuery = useQuery({
    ...decisionResolversQueryOptions({ enabled: props.active }),
    staleTime: 5_000,
  });
  const projectsQuery = useQuery({
    queryKey: PROJECTS_QUERY_KEY,
    queryFn: () => ensureNativeApi().orchestration.getShellSnapshot(),
    enabled: props.active,
    staleTime: 5_000,
  });

  if (!props.active) return null;

  const projects = (projectsQuery.data?.projects ?? []).map((project) => ({
    id: String(project.id),
    title: project.title,
  }));
  const threadsByProject = new Map<string, Array<{ id: string; title: string }>>();
  for (const thread of projectsQuery.data?.threads ?? []) {
    if ((thread.archivedAt ?? null) !== null) continue;
    const list = threadsByProject.get(String(thread.projectId)) ?? [];
    list.push({ id: String(thread.id), title: thread.title });
    threadsByProject.set(String(thread.projectId), list);
  }
  const resolvers = resolversQuery.data?.resolvers ?? [];
  // A removed resolver leaves a stale id behind; it never shows as the default.
  const defaultResolverId = resolvers.some(
    (resolver) => resolver.resolverId === settings.decisionDefaultResolverId,
  )
    ? settings.decisionDefaultResolverId
    : "";
  const usage = new Map(
    (resolversQuery.data?.monthUsage ?? []).map((entry) => [entry.resolverId, entry]),
  );
  const editing = resolvers.find((resolver) => resolver.resolverId === editingId) ?? null;
  const closeForm = () => {
    setEditingId(null);
    setFormEpoch((current) => current + 1);
  };

  return (
    <div className="space-y-6">
      {generated ? (
        <SettingsSection
          translateTitle={false}
          title={t("settings:decisions_secretTitle", { name: generated.name })}
        >
          <SettingsRow
            title="settings:decisions_secretLabel"
            description="settings:decisions_secretDescription"
            control={
              <div className="flex items-center gap-2">
                <Button size="xs" variant="outline" onClick={() => copySecret(generated.secret)}>
                  {t("settings:decisions_secretCopy")}
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setGenerated(null)}>
                  {t("git:detail_done")}
                </Button>
              </div>
            }
          >
            <pre
              data-testid="decision-generated-secret"
              className="mt-3 overflow-x-auto rounded-lg border border-border/70 bg-muted/30 p-3 text-ui-sm leading-relaxed"
            >
              {generated.secret}
            </pre>
          </SettingsRow>
        </SettingsSection>
      ) : null}

      <SettingsSection title="settings:decisions_resolvers">
        {resolversQuery.isLoading ? (
          <SettingsListRow title={t("settings:decisions_loading")} />
        ) : resolvers.length > 0 ? (
          resolvers.map((resolver) => (
            <ResolverRow
              key={resolver.resolverId}
              resolver={resolver}
              usage={usage.get(resolver.resolverId)}
              isDefault={defaultResolverId === resolver.resolverId}
              canChooseDefault={resolvers.length > 1}
              onSetDefault={(resolverId) =>
                updateSettings({ decisionDefaultResolverId: resolverId })
              }
              onEdit={() => setEditingId(resolver.resolverId)}
            />
          ))
        ) : (
          <SettingsListRow
            title={t("settings:decisions_emptyTitle")}
            description={t("settings:decisions_emptyDescription")}
          />
        )}
      </SettingsSection>

      <ResolverForm
        key={editing ? `edit:${editing.resolverId}` : `new:${formEpoch}`}
        resolver={editing}
        projects={projects}
        threadsByProject={threadsByProject}
        onCancel={editing ? closeForm : null}
        onSaved={(secret) => {
          if (secret) setGenerated(secret);
          closeForm();
        }}
      />
    </div>
  );
}
