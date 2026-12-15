import { Schema } from "effect";
import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString, TrimmedString } from "./baseSchemas";
import {
  CLAUDE_AUTO_EFFORT_OPTIONS,
  CLAUDE_AUTO_SLOT_IDS,
  DEFAULT_GIT_TEXT_GENERATION_MODEL,
} from "./model";
import { ModelSelection, ProviderKind, RuntimeMode, ThreadEnvironmentMode } from "./orchestration";
import { ProviderInstanceConfigMap, ProviderInstanceId } from "./providerInstance";

const StringSetting = TrimmedString.check(Schema.isMaxLength(4096));
const CustomModels = Schema.Array(Schema.String.check(Schema.isMaxLength(256))).pipe(
  Schema.withDecodingDefault(() => []),
);
export const DEFAULT_CODEX_ACCOUNT_ID = "default";

// How long an idle side chat stays usable before the server expires it.
export const SidechatExpiry = Schema.Literals(["1h", "24h", "never"]);
export type SidechatExpiry = typeof SidechatExpiry.Type;
export const THREAD_TITLE_MAX_WORDS_OPTIONS = [3, 4, 5, 6, 7, 8] as const;
export const ThreadTitleMaxWords = Schema.Literals(THREAD_TITLE_MAX_WORDS_OPTIONS);
export type ThreadTitleMaxWords = typeof ThreadTitleMaxWords.Type;
export const DEFAULT_THREAD_TITLE_MAX_WORDS: ThreadTitleMaxWords = 6;

export const SourceControlWritingStyle = Schema.Literals(["repository", "conventional", "custom"]);
export type SourceControlWritingStyle = typeof SourceControlWritingStyle.Type;
export const MAX_SOURCE_CONTROL_CUSTOM_INSTRUCTIONS_LENGTH = 4096;
export const SourceControlCustomInstructions = Schema.String.check(
  Schema.isMaxLength(MAX_SOURCE_CONTROL_CUSTOM_INSTRUCTIONS_LENGTH),
);

export const CodexAccountId = TrimmedString.check(Schema.isMaxLength(64));
export type CodexAccountId = typeof CodexAccountId.Type;

export const CodexAccountConfig = Schema.Struct({
  id: CodexAccountId,
  label: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  homePath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  shadowHomePath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
});
export type CodexAccountConfig = typeof CodexAccountConfig.Type;

const CodexAccountConfigs = Schema.Array(CodexAccountConfig).pipe(
  Schema.withDecodingDefault(() => []),
);

const ProviderSettingsBase = {
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  customModels: CustomModels,
};

export const CodexServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "codex")),
  homePath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  accounts: CodexAccountConfigs,
  selectedAccountId: CodexAccountId.pipe(
    Schema.withDecodingDefault(() => DEFAULT_CODEX_ACCOUNT_ID),
  ),
});
export type CodexServerProviderSettings = typeof CodexServerProviderSettings.Type;

// Auto-compact window a user may pin per Claude model: "auto", "1m" or a whole
// number of thousands from 100k to 1000k, the range the Agent SDK accepts.
export const ClaudeAutoCompactWindowSetting = Schema.String.check(
  Schema.isPattern(/^(?:auto|1m|(?:[1-9]\d{2}|1000)k)$/u),
);
export type ClaudeAutoCompactWindowSetting = typeof ClaudeAutoCompactWindowSetting.Type;

export const MAX_CLAUDE_MODEL_SETTINGS = 64;
const ClaudeModelSlugKey = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));
export const ClaudeModelSettings = Schema.Struct({
  autoCompactWindow: Schema.optionalKey(ClaudeAutoCompactWindowSetting),
});
export type ClaudeModelSettings = typeof ClaudeModelSettings.Type;

export const ClaudeAutoEffortSetting = Schema.Literals(CLAUDE_AUTO_EFFORT_OPTIONS);

const claudeAutoRoutingSlot = (defaults: {
  readonly model: string;
  readonly effort: typeof ClaudeAutoEffortSetting.Type;
  readonly maxEffort: typeof ClaudeAutoEffortSetting.Type;
}) =>
  Schema.Struct({
    model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)).pipe(
      Schema.withDecodingDefault(() => defaults.model),
    ),
    effort: ClaudeAutoEffortSetting.pipe(Schema.withDecodingDefault(() => defaults.effort)),
    maxEffort: ClaudeAutoEffortSetting.pipe(Schema.withDecodingDefault(() => defaults.maxEffort)),
  }).pipe(Schema.withDecodingDefault(() => ({})));

// Basic is the optional cheapest tier (exploration, searches, reading, running checks). It
// has no default model: absent means unset, and an unset slot is never routed to. Saved
// settings written before Basic existed therefore keep routing exactly as before.
const ClaudeAutoBasicSlot = Schema.Struct({
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  effort: ClaudeAutoEffortSetting.pipe(Schema.withDecodingDefault(() => "low" as const)),
  maxEffort: ClaudeAutoEffortSetting.pipe(Schema.withDecodingDefault(() => "low" as const)),
});

export const ClaudeAutoJudgeSlot = Schema.Literals(CLAUDE_AUTO_SLOT_IDS);
export type ClaudeAutoJudgeSlot = typeof ClaudeAutoJudgeSlot.Type;

// What breaks a tie when the rules router is uncertain (only while `classifier` is on):
// a one-shot call to a slot's model, or a configured Decisions resolver.
export const ClaudeAutoJudgeKind = Schema.Literals(["model", "resolver"]);
export type ClaudeAutoJudgeKind = typeof ClaudeAutoJudgeKind.Type;

export const CLAUDE_AUTO_RESERVE_PERCENT_MAX = 50;
const ClaudeAutoReservePercent = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: CLAUDE_AUTO_RESERVE_PERCENT_MAX }),
);

// Slots the Claude "Auto" model routes between (D-163). Light falls back to
// Sonnet 5 low at routing time when the account does not list Haiku.
export const ClaudeAutoRoutingSettings = Schema.Struct({
  slots: Schema.Struct({
    basic: Schema.optionalKey(ClaudeAutoBasicSlot),
    light: claudeAutoRoutingSlot({
      model: "claude-haiku-4-5",
      effort: "low",
      maxEffort: "medium",
    }),
    standard: claudeAutoRoutingSlot({
      model: "claude-sonnet-5",
      effort: "medium",
      maxEffort: "high",
    }),
    heavy: claudeAutoRoutingSlot({
      model: "claude-opus-5-5",
      effort: "high",
      maxEffort: "xhigh",
    }),
  }).pipe(Schema.withDecodingDefault(() => ({}))),
  // Share of a usage window Auto keeps free before stepping down a slot.
  reservePercent: ClaudeAutoReservePercent.pipe(Schema.withDecodingDefault(() => 20)),
  // On: an uncertain rules decision may be broken by `judge`. Off: rules only.
  classifier: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  judge: ClaudeAutoJudgeKind.pipe(Schema.withDecodingDefault(() => "model" as const)),
  // Which slot's model runs the classifier when `judge` is "model".
  judgeSlot: ClaudeAutoJudgeSlot.pipe(Schema.withDecodingDefault(() => "light" as const)),
  // Decisions resolver for `judge: "resolver"`; empty means the default resolver.
  judgeResolverId: Schema.String.check(Schema.isMaxLength(128)).pipe(
    Schema.withDecodingDefault(() => ""),
  ),
});
export type ClaudeAutoRoutingSettings = typeof ClaudeAutoRoutingSettings.Type;

// `null` clears the optional Basic slot; a model is required to set it.
const ClaudeAutoBasicSlotPatch = Schema.Struct({
  model: TrimmedNonEmptyString.check(Schema.isMaxLength(256)),
  effort: Schema.optionalKey(ClaudeAutoEffortSetting),
  maxEffort: Schema.optionalKey(ClaudeAutoEffortSetting),
});

const ClaudeAutoRoutingSlotPatch = Schema.Struct({
  model: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(256))),
  effort: Schema.optionalKey(ClaudeAutoEffortSetting),
  maxEffort: Schema.optionalKey(ClaudeAutoEffortSetting),
});

export const ClaudeServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "claude")),
  homePath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  launchArgs: Schema.String.check(Schema.isMaxLength(4096)).pipe(
    Schema.withDecodingDefault(() => ""),
  ),
  // Claude Code keeps Artifact publishing (and `/design`, `/slides`) off for
  // Agent SDK sessions unless the host opts in.
  enableArtifacts: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // Spawns Claude Code with `--chrome` so the Claude in Chrome extension's
  // browser tools are available. Toggled from Settings or `/chrome`.
  enableChrome: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // On by default: resuming a large session after a long pause re-caches the
  // whole history in one request, which can take several percent of a usage
  // window. Synara asks the way Claude Code's interactive resume prompt does;
  // embedded (SDK) Claude Code alone never asks.
  confirmColdCacheResume: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  // Per-model settings keyed by the canonical Claude model slug (no `[1m]`).
  modelSettings: Schema.Record(ClaudeModelSlugKey, ClaudeModelSettings).pipe(
    Schema.check(Schema.isMaxProperties(MAX_CLAUDE_MODEL_SETTINGS)),
    Schema.withDecodingDefault(() => ({})),
  ),
  autoRouting: ClaudeAutoRoutingSettings.pipe(Schema.withDecodingDefault(() => ({}))),
});
export type ClaudeServerProviderSettings = typeof ClaudeServerProviderSettings.Type;

export const TURN_IDLE_TIMEOUT_CHOICES = [
  "default",
  "5",
  "10",
  "15",
  "20",
  "30",
  "60",
  "120",
  "off",
] as const;
export const TurnIdleTimeout = Schema.Literals(TURN_IDLE_TIMEOUT_CHOICES);
export type TurnIdleTimeout = typeof TurnIdleTimeout.Type;

export const AntigravityServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "agy")),
});
export type AntigravityServerProviderSettings = typeof AntigravityServerProviderSettings.Type;

export const GrokServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "grok")),
});
export type GrokServerProviderSettings = typeof GrokServerProviderSettings.Type;

export const DroidServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "droid")),
});
export type DroidServerProviderSettings = typeof DroidServerProviderSettings.Type;

export const CursorServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "cursor-agent")),
  apiEndpoint: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
});
export type CursorServerProviderSettings = typeof CursorServerProviderSettings.Type;

export const OpenCodeServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "opencode")),
  serverUrl: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  serverPasswordConfigured: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  experimentalWebSockets: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
});
export type OpenCodeServerProviderSettings = typeof OpenCodeServerProviderSettings.Type;

export const PiServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "pi")),
  agentDir: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
});
export type PiServerProviderSettings = typeof PiServerProviderSettings.Type;
export const OmpServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "omp")),
  agentDir: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
});
export type OmpServerProviderSettings = typeof OmpServerProviderSettings.Type;

export const DevinServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  binaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "devin")),
});
export type DevinServerProviderSettings = typeof DevinServerProviderSettings.Type;

/**
 * How the ChatGPT web connector reaches this server. `off` keeps the local MCP
 * endpoint disabled; `manual` leaves tunneling to the user and only publishes
 * the loopback connector URL; `cloudflared` runs a Cloudflare quick tunnel;
 * `openai` runs the OpenAI Secure MCP Tunnel client against a tunnel id.
 */
export const ChatGptTunnelMode = Schema.Literals(["off", "manual", "cloudflared", "openai"]);
export type ChatGptTunnelMode = typeof ChatGptTunnelMode.Type;

export const CHATGPT_MAX_WORKERS_DEFAULT = 2;

export const ChatGptServerProviderSettings = Schema.Struct({
  ...ProviderSettingsBase,
  tunnelMode: ChatGptTunnelMode.pipe(Schema.withDecodingDefault(() => "off")),
  tunnelBinaryPath: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  openAiTunnelId: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  openAiTunnelApiKeyConfigured: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  /** Simultaneous worker chats the agents tool may keep active (1-8). */
  maxWorkers: Schema.Int.pipe(Schema.withDecodingDefault(() => CHATGPT_MAX_WORKERS_DEFAULT)),
});
export type ChatGptServerProviderSettings = typeof ChatGptServerProviderSettings.Type;

const DisabledSkillNames = Schema.Array(Schema.String.check(Schema.isMaxLength(256))).pipe(
  Schema.withDecodingDefault(() => []),
);

// User-level skill toggles. Skills are keyed by lowercased name because the
// unified catalog dedupes provider copies of the same skill by name.
export const SkillsServerSettings = Schema.Struct({
  disabled: DisabledSkillNames,
});
export type SkillsServerSettings = typeof SkillsServerSettings.Type;

// Fork (BOTN-S11): Mates are on by default on every host, a desktop or a headless server alike;
// an owner turns them off in settings.json with `"mates": { "enabled": false }`. Read when the
// server starts; deliberately absent from ServerSettingsPatch, so no client RPC can switch it.
export const MatesServerSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
});
export type MatesServerSettings = typeof MatesServerSettings.Type;

// Keep-awake behaviour for macOS `caffeinate`. "agent" keeps the machine awake
// only while at least one agent turn is running.
// Days without activity before a chat is archived automatically, and days a chat
// stays archived before it is deleted for good. 0 turns either step off.
export const ThreadAutoArchiveDays = Schema.Literals([0, 3, 7, 14, 30, 60, 90]);
export type ThreadAutoArchiveDays = typeof ThreadAutoArchiveDays.Type;
export const ArchivedThreadDeleteDays = Schema.Literals([0, 7, 14, 30, 60, 90]);
export type ArchivedThreadDeleteDays = typeof ArchivedThreadDeleteDays.Type;

// D4/HUB-93: minutes after it starts that an agent's wait without its own deadline
// is due. A due wait notices the caller once; it never stops or wakes anyone.
export const WAIT_DEADLINE_MIN_MINUTES = 5;
export const WAIT_DEADLINE_MAX_MINUTES = 240;
export const DEFAULT_WAIT_DEADLINE_MINUTES = 30;
export const WaitDeadlineMinutes = Schema.Int.check(
  Schema.isBetween({ minimum: WAIT_DEADLINE_MIN_MINUTES, maximum: WAIT_DEADLINE_MAX_MINUTES }),
);
export type WaitDeadlineMinutes = typeof WaitDeadlineMinutes.Type;

// Auto-compact window new Claude turns use when the chat hasn't picked one.
// Values mirror the Claude model capabilities' auto-compact options.
export const ClaudeDefaultAutoCompactWindow = Schema.Literals(["auto", "200k", "400k", "1m"]);
export type ClaudeDefaultAutoCompactWindow = typeof ClaudeDefaultAutoCompactWindow.Type;

export const KeepAwakeMode = Schema.Literals(["always", "agent", "off"]);
export type KeepAwakeMode = typeof KeepAwakeMode.Type;
export const DEFAULT_KEEP_AWAKE_MODE: KeepAwakeMode = "off";

// Desktop app updates in the background on this machine. "download" fetches a new
// release on its own; "download-and-install-on-quit" also installs it when the user
// quits with no chat running. Never restarts the app on its own. Off by default.
export const DesktopBackgroundUpdateMode = Schema.Literals([
  "off",
  "download",
  "download-and-install-on-quit",
]);
export type DesktopBackgroundUpdateMode = typeof DesktopBackgroundUpdateMode.Type;

// What a new chat's composer starts from on every client of this server. Clients
// write it when the user changes a new chat's model, effort, speed or access mode,
// and follow other clients' changes live through settings updates.
export const NewThreadDefaults = Schema.Struct({
  // The last selection used on each provider instance, so switching provider
  // restores that provider's own model and options.
  modelSelectionByProvider: Schema.Record(ProviderInstanceId, ModelSelection).pipe(
    Schema.withDecodingDefault(() => ({})),
  ),
  // The provider instance a new chat starts on; null until one is chosen.
  activeProvider: Schema.NullOr(ProviderInstanceId).pipe(Schema.withDecodingDefault(() => null)),
  // Null until chosen; new chats then start in DEFAULT_RUNTIME_MODE.
  runtimeMode: Schema.NullOr(RuntimeMode).pipe(Schema.withDecodingDefault(() => null)),
  // The orchestra worker a new chat starts with; null means orchestra mode is off.
  orchestraWorker: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(() => null)),
});
export type NewThreadDefaults = typeof NewThreadDefaults.Type;

export const ServerSettings = Schema.Struct({
  autoResumeAfterUsageLimits: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // Server-owned epoch: disabling invalidates pending waits across a rapid re-enable/restart.
  usageLimitRecoveryEpoch: NonNegativeInt.pipe(Schema.withDecodingDefault(() => 0)),
  // #154: resume turns cut short by a server restart or update (bounded by a retry cap).
  continueThreadsAfterRestart: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  enableAssistantStreaming: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  autoUpdateProviderClis: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  keepAwakeMode: KeepAwakeMode.pipe(Schema.withDecodingDefault(() => DEFAULT_KEEP_AWAKE_MODE)),
  turnIdleTimeout: TurnIdleTimeout.pipe(Schema.withDecodingDefault(() => "default" as const)),
  lowerProviderProcessPriority: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  defaultThreadEnvMode: ThreadEnvironmentMode.pipe(Schema.withDecodingDefault(() => "local")),
  addProjectBaseDirectory: StringSetting.pipe(Schema.withDecodingDefault(() => "")),
  hostedWorkspaceUrl: Schema.optionalKey(StringSetting),
  // The GitHub inbox reads one repository per project (the preferred remote). When true it also
  // reads the project's other GitHub remotes, such as the upstream of a fork.
  githubInboxIncludeUpstreams: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // Owner-only, off by default: list live Claude/Codex CLI sessions found in their
  // transcripts on this computer (metadata only, #101 D1).
  externalCliSessionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  sidechatExpiry: SidechatExpiry.pipe(Schema.withDecodingDefault(() => "1h")),
  threadAutoArchiveDays: ThreadAutoArchiveDays.pipe(Schema.withDecodingDefault(() => 7)),
  archivedThreadDeleteDays: ArchivedThreadDeleteDays.pipe(Schema.withDecodingDefault(() => 0)),
  // Decisions resolver used when an agent or feature (Claude Auto) names none. Empty means the
  // first resolver that fits, in registration order. A removed or disabled resolver is ignored.
  decisionDefaultResolverId: Schema.String.check(Schema.isMaxLength(128)).pipe(
    Schema.withDecodingDefault(() => ""),
  ),
  waitDeadlineMinutes: WaitDeadlineMinutes.pipe(
    Schema.withDecodingDefault(() => DEFAULT_WAIT_DEADLINE_MINUTES),
  ),
  backgroundCompactionEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  claudeDefaultAutoCompactWindow: ClaudeDefaultAutoCompactWindow.pipe(
    Schema.withDecodingDefault(() => "200k"),
  ),
  // Archive a chat once every PR linked to it is merged or closed.
  threadAutoArchiveOnPullRequestClose: Schema.Boolean.pipe(Schema.withDecodingDefault(() => false)),
  // Inbox chat recaps (Beta): a short AI recap of each chat when its turn ends, written with the
  // text-generation model above. Inert where the feature is off (Stable).
  inboxChatRecapsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  threadTitleMaxWords: ThreadTitleMaxWords.pipe(
    Schema.withDecodingDefault(() => DEFAULT_THREAD_TITLE_MAX_WORDS),
  ),
  sourceControlWritingStyle: SourceControlWritingStyle.pipe(
    Schema.withDecodingDefault(() => "repository"),
  ),
  sourceControlCustomInstructions: SourceControlCustomInstructions.pipe(
    Schema.withDecodingDefault(() => ""),
  ),
  // Ends the description of a pull request Synara creates with a "Created with Synara" link.
  gitAttributionEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(() => true)),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(() => ({
      provider: "codex" as const,
      model: DEFAULT_GIT_TEXT_GENERATION_MODEL,
    })),
  ),
  providers: Schema.Struct({
    codex: CodexServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    claudeAgent: ClaudeServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    cursor: CursorServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    devin: DevinServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    antigravity: AntigravityServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    grok: GrokServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    droid: DroidServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    opencode: OpenCodeServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    pi: PiServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    chatgpt: ChatGptServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
    omp: OmpServerProviderSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  }).pipe(Schema.withDecodingDefault(() => ({}))),
  providerInstances: ProviderInstanceConfigMap.pipe(Schema.withDecodingDefault(() => ({}))),
  skills: SkillsServerSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  mates: MatesServerSettings.pipe(Schema.withDecodingDefault(() => ({}))),
  newThreadDefaults: NewThreadDefaults.pipe(Schema.withDecodingDefault(() => ({}))),
  // When the first-run welcome tour was completed or skipped. Server-backed so a
  // browser-storage reset does not replay setup on an already configured install.
  onboardingCompletedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  desktopBackgroundUpdate: DesktopBackgroundUpdateMode.pipe(
    Schema.withDecodingDefault(() => "off"),
  ),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

// Public settings are structurally separate so the RPC contract can remain an
// explicitly redacted boundary if server-only settings gain more fields later.
export const ServerSettingsView = ServerSettings;
export type ServerSettingsView = typeof ServerSettingsView.Type;

export const DEFAULT_SERVER_SETTINGS_VIEW: ServerSettingsView = Schema.decodeSync(
  ServerSettingsView,
)({});

const ModelSelectionPatch = Schema.Struct({
  provider: Schema.optionalKey(ProviderKind),
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(256))),
  options: Schema.optionalKey(Schema.Unknown),
});

const ProviderSettingsBasePatch = {
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(StringSetting),
  customModels: Schema.optionalKey(CustomModels),
};

export const ServerSettingsPatch = Schema.Struct({
  autoResumeAfterUsageLimits: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterRestart: Schema.optionalKey(Schema.Boolean),
  enableAssistantStreaming: Schema.optionalKey(Schema.Boolean),
  autoUpdateProviderClis: Schema.optionalKey(Schema.Boolean),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  keepAwakeMode: Schema.optionalKey(KeepAwakeMode),
  turnIdleTimeout: Schema.optionalKey(TurnIdleTimeout),
  lowerProviderProcessPriority: Schema.optionalKey(Schema.Boolean),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvironmentMode),
  addProjectBaseDirectory: Schema.optionalKey(StringSetting),
  hostedWorkspaceUrl: Schema.optionalKey(StringSetting),
  githubInboxIncludeUpstreams: Schema.optionalKey(Schema.Boolean),
  externalCliSessionsEnabled: Schema.optionalKey(Schema.Boolean),
  sidechatExpiry: Schema.optionalKey(SidechatExpiry),
  threadAutoArchiveDays: Schema.optionalKey(ThreadAutoArchiveDays),
  archivedThreadDeleteDays: Schema.optionalKey(ArchivedThreadDeleteDays),
  decisionDefaultResolverId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  waitDeadlineMinutes: Schema.optionalKey(WaitDeadlineMinutes),
  backgroundCompactionEnabled: Schema.optionalKey(Schema.Boolean),
  claudeDefaultAutoCompactWindow: Schema.optionalKey(ClaudeDefaultAutoCompactWindow),
  threadAutoArchiveOnPullRequestClose: Schema.optionalKey(Schema.Boolean),
  inboxChatRecapsEnabled: Schema.optionalKey(Schema.Boolean),
  threadTitleMaxWords: Schema.optionalKey(ThreadTitleMaxWords),
  sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyle),
  sourceControlCustomInstructions: Schema.optionalKey(SourceControlCustomInstructions),
  gitAttributionEnabled: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          homePath: Schema.optionalKey(StringSetting),
          accounts: Schema.optionalKey(CodexAccountConfigs),
          selectedAccountId: Schema.optionalKey(CodexAccountId),
        }),
      ),
      claudeAgent: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          homePath: Schema.optionalKey(StringSetting),
          launchArgs: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
          enableArtifacts: Schema.optionalKey(Schema.Boolean),
          enableChrome: Schema.optionalKey(Schema.Boolean),
          confirmColdCacheResume: Schema.optionalKey(Schema.Boolean),
          // Merged per model: `null` removes that model's entry.
          modelSettings: Schema.optionalKey(
            Schema.Record(ClaudeModelSlugKey, Schema.NullOr(ClaudeModelSettings)).pipe(
              Schema.check(Schema.isMaxProperties(MAX_CLAUDE_MODEL_SETTINGS)),
            ),
          ),
          autoRouting: Schema.optionalKey(
            Schema.Struct({
              slots: Schema.optionalKey(
                Schema.Struct({
                  basic: Schema.optionalKey(Schema.NullOr(ClaudeAutoBasicSlotPatch)),
                  light: Schema.optionalKey(ClaudeAutoRoutingSlotPatch),
                  standard: Schema.optionalKey(ClaudeAutoRoutingSlotPatch),
                  heavy: Schema.optionalKey(ClaudeAutoRoutingSlotPatch),
                }),
              ),
              reservePercent: Schema.optionalKey(ClaudeAutoReservePercent),
              classifier: Schema.optionalKey(Schema.Boolean),
              judge: Schema.optionalKey(ClaudeAutoJudgeKind),
              judgeSlot: Schema.optionalKey(ClaudeAutoJudgeSlot),
              judgeResolverId: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
            }),
          ),
        }),
      ),
      cursor: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          apiEndpoint: Schema.optionalKey(StringSetting),
        }),
      ),
      antigravity: Schema.optionalKey(Schema.Struct(ProviderSettingsBasePatch)),
      grok: Schema.optionalKey(Schema.Struct(ProviderSettingsBasePatch)),
      droid: Schema.optionalKey(Schema.Struct(ProviderSettingsBasePatch)),
      opencode: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          serverUrl: Schema.optionalKey(StringSetting),
          serverPassword: Schema.optionalKey(StringSetting),
          experimentalWebSockets: Schema.optionalKey(Schema.Boolean),
        }),
      ),
      pi: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          binaryPath: Schema.optionalKey(StringSetting),
          agentDir: Schema.optionalKey(StringSetting),
        }),
      ),
      chatgpt: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          tunnelMode: Schema.optionalKey(ChatGptTunnelMode),
          tunnelBinaryPath: Schema.optionalKey(StringSetting),
          openAiTunnelId: Schema.optionalKey(StringSetting),
          // Secret: extracted into the server secret store, never echoed back.
          openAiTunnelApiKey: Schema.optionalKey(StringSetting),
          maxWorkers: Schema.optionalKey(Schema.Int),
        }),
      ),
      devin: Schema.optionalKey(Schema.Struct(ProviderSettingsBasePatch)),
      omp: Schema.optionalKey(
        Schema.Struct({
          ...ProviderSettingsBasePatch,
          binaryPath: Schema.optionalKey(StringSetting),
          agentDir: Schema.optionalKey(StringSetting),
        }),
      ),
    }),
  ),
  providerInstances: Schema.optionalKey(ProviderInstanceConfigMap),
  skills: Schema.optionalKey(
    Schema.Struct({
      disabled: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(256)))),
    }),
  ),
  newThreadDefaults: Schema.optionalKey(
    Schema.Struct({
      // Each named provider instance's selection is replaced whole; the others are kept.
      modelSelectionByProvider: Schema.optionalKey(
        Schema.Record(ProviderInstanceId, ModelSelection),
      ),
      activeProvider: Schema.optionalKey(Schema.NullOr(ProviderInstanceId)),
      runtimeMode: Schema.optionalKey(Schema.NullOr(RuntimeMode)),
      // Replaced whole, like each provider's selection above.
      orchestraWorker: Schema.optionalKey(Schema.NullOr(ModelSelection)),
    }),
  ),
  onboardingCompletedAt: Schema.optionalKey(Schema.NullOr(IsoDateTime)),
  desktopBackgroundUpdate: Schema.optionalKey(DesktopBackgroundUpdateMode),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export class ServerSettingsError extends Schema.TaggedErrorClass<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    detail: Schema.String,
    cause: Schema.optional(Schema.Defect),
  },
) {
  override get message(): string {
    return `Server settings error at ${this.settingsPath}: ${this.detail}`;
  }
}
