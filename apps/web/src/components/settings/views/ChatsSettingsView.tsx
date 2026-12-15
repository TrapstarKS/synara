// FILE: ChatsSettingsView.tsx
// Purpose: Settings › Chats: composer and conversation behavior, code review defaults, confirmations.
// Layer: Settings view
// Exports: ChatsSettingsView

import {
  ArchivedThreadDeleteDays,
  type ClaudeDefaultAutoCompactWindow,
  type SidechatExpiry,
  THREAD_TITLE_MAX_WORDS_OPTIONS,
  ThreadAutoArchiveDays,
  type ThreadTitleMaxWords,
  WaitDeadlineMinutes,
} from "@synara/contracts";
import { Schema } from "effect";
import {
  type AppSettingsBinding,
  type FollowUpBehavior,
  type GitHubLinkOpenTarget,
  type VoiceEnterBehavior,
} from "~/appSettings";
import { CHAT_RECAPS_ON } from "~/betaFeatures";
import { useChatRecapsStore } from "~/chatRecaps/chatRecapsStore";
import { BooleanSettingRow } from "~/components/settings/BooleanSettingRow";
import {
  SettingResetButton,
  SettingsSegmentedControl,
  SettingsSelectControl,
} from "~/components/settings/SettingControls";
import { SettingsRow, SettingsSection } from "~/components/settings/SettingsPanelPrimitives";
import { SelectItem } from "~/components/ui/select";
import {
  DEFAULT_DIFF_RENDER_MODE,
  DIFF_RENDER_MODE_STORAGE_KEY,
  type DiffRenderMode,
  DiffRenderModeSchema,
} from "~/diffRenderMode";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { useTranslation } from "~/i18n";

const FOLLOW_UP_BEHAVIOR_OPTIONS = [
  { value: "queue", label: "settings:queue" },
  { value: "steer", label: "chat:queuedActions_steer" },
] as const satisfies ReadonlyArray<{ value: FollowUpBehavior; label: string }>;

const SIDECHAT_EXPIRY_OPTIONS = [
  { value: "1h", label: "settings:1Hour" },
  { value: "24h", label: "settings:24Hours" },
  { value: "never", label: "settings:detail_never" },
] as const satisfies ReadonlyArray<{ value: SidechatExpiry; label: string }>;

const CLAUDE_AUTO_COMPACT_WINDOW_OPTIONS = [
  { value: "auto", label: "settings:claudeAutoCompact_auto" },
  { value: "200k", label: "settings:claudeAutoCompact_200k" },
  { value: "400k", label: "settings:claudeAutoCompact_400k" },
  { value: "1m", label: "settings:claudeAutoCompact_1m" },
] as const satisfies ReadonlyArray<{ value: ClaudeDefaultAutoCompactWindow; label: string }>;

const THREAD_AUTO_ARCHIVE_DAY_OPTIONS = ThreadAutoArchiveDays.literals;
const ARCHIVED_THREAD_DELETE_DAY_OPTIONS = ArchivedThreadDeleteDays.literals;
// Presets inside D4's 5–240 minute range; a value set elsewhere is listed too.
const WAIT_DEADLINE_MINUTE_OPTIONS = [5, 10, 15, 30, 60, 120, 240] as const;

const GITHUB_LINK_OPEN_TARGET_LABELS = {
  app: "settings:inSynara",
  browser: "settings:inAppBrowser",
  external: "settings:externalBrowser",
} as const satisfies Record<GitHubLinkOpenTarget, string>;

const VOICE_ENTER_BEHAVIOR_OPTIONS = [
  { value: "stop", label: "chat:stop" },
  { value: "send", label: "settings:stopAndSend" },
] as const satisfies ReadonlyArray<{ value: VoiceEnterBehavior; label: string }>;

type EffortDisplay = "both" | "bars" | "label";

const EFFORT_DISPLAY_OPTIONS = [
  { value: "both", label: "settings:effortDisplay_both" },
  { value: "bars", label: "settings:effortDisplay_bars" },
  { value: "label", label: "settings:effortDisplay_label" },
] as const satisfies ReadonlyArray<{ value: EffortDisplay; label: string }>;

// Two stored switches back the one choice; bars off always keeps the name.
function resolveEffortDisplay(settings: {
  readonly composerEffortBars: boolean;
  readonly composerEffortLabel: boolean;
}): EffortDisplay {
  if (!settings.composerEffortBars) return "label";
  return settings.composerEffortLabel ? "both" : "bars";
}

// ── Settings UI primitives ────────────────────────────────────────────────

// Shared settings controls live in ~/components/settings/SettingControls.

export function ChatsSettingsView(binding: AppSettingsBinding) {
  const { settings, defaults, updateSettings } = binding;
  const { t } = useTranslation();
  const retentionDaysLabel = (days: number) =>
    days === 0 ? t("settings:detail_never") : t("settings:retentionDays", { count: days });
  const recapsStatus = useChatRecapsStore((store) => store.status);
  const [defaultDiffRenderMode, setDefaultDiffRenderMode] = useLocalStorage(
    DIFF_RENDER_MODE_STORAGE_KEY,
    DEFAULT_DIFF_RENDER_MODE,
    DiffRenderModeSchema,
  );
  return (
    <div className="space-y-6">
      <SettingsSection title="settings:conversation">
        <SettingsRow
          id="setting-follow-up-behavior"
          title="settings:followUpBehavior"
          description="settings:chooseWhetherMessagesSentDuringAnActiveTurnWait2"
          resetAction={
            settings.followUpBehavior !== defaults.followUpBehavior ? (
              <SettingResetButton
                label={t("settings:followUpBehavior2")}
                onClick={() =>
                  updateSettings({
                    followUpBehavior: defaults.followUpBehavior,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={settings.followUpBehavior}
              onValueChange={(value) => updateSettings({ followUpBehavior: value })}
              ariaLabel={t("settings:followUpBehavior")}
              options={FOLLOW_UP_BEHAVIOR_OPTIONS}
            />
          }
        />

        <SettingsRow
          id="setting-side-chat-expiry"
          title="settings:sideChatExpiry"
          description="settings:expireASideChatAfterItSitsIdleUnviewed"
          resetAction={
            settings.sidechatExpiry !== defaults.sidechatExpiry ? (
              <SettingResetButton
                label={t("settings:sideChatExpiry2")}
                onClick={() =>
                  updateSettings({
                    sidechatExpiry: defaults.sidechatExpiry,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={settings.sidechatExpiry}
              onValueChange={(value) => updateSettings({ sidechatExpiry: value })}
              ariaLabel={t("settings:sideChatExpiry")}
              options={SIDECHAT_EXPIRY_OPTIONS}
            />
          }
        />

        <BooleanSettingRow
          {...binding}
          id="setting-background-compaction"
          settingKey="backgroundCompactionEnabled"
          title="settings:backgroundCompaction"
          description="settings:backgroundCompactionDescription"
          resetLabel="settings:backgroundCompaction"
          ariaLabel="settings:backgroundCompaction"
        />

        <SettingsRow
          id="setting-claude-default-auto-compact"
          title="settings:claudeDefaultAutoCompact"
          description="settings:claudeDefaultAutoCompactDescription"
          resetAction={
            settings.claudeDefaultAutoCompactWindow !== defaults.claudeDefaultAutoCompactWindow ? (
              <SettingResetButton
                label={t("settings:claudeDefaultAutoCompact2")}
                onClick={() =>
                  updateSettings({
                    claudeDefaultAutoCompactWindow: defaults.claudeDefaultAutoCompactWindow,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={settings.claudeDefaultAutoCompactWindow}
              onValueChange={(value) => updateSettings({ claudeDefaultAutoCompactWindow: value })}
              ariaLabel={t("settings:claudeDefaultAutoCompact")}
              options={CLAUDE_AUTO_COMPACT_WINDOW_OPTIONS}
            />
          }
        />

        <SettingsRow
          id="setting-thread-title-max-words"
          title="settings:maxTitleWords"
          description="settings:autoGeneratedThreadTitlesUseAtMostThisMany"
          resetAction={
            settings.threadTitleMaxWords !== defaults.threadTitleMaxWords ? (
              <SettingResetButton
                label={t("settings:maxTitleWords2")}
                onClick={() =>
                  updateSettings({
                    threadTitleMaxWords: defaults.threadTitleMaxWords,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSelectControl
              value={String(settings.threadTitleMaxWords)}
              onValueChange={(value) => {
                const next = THREAD_TITLE_MAX_WORDS_OPTIONS.find(
                  (option) => String(option) === value,
                );
                if (next === undefined) return;
                updateSettings({ threadTitleMaxWords: next satisfies ThreadTitleMaxWords });
              }}
              ariaLabel={t("settings:maxTitleWords")}
              triggerClassName="w-full sm:w-32"
              valueContent={t("settings:titleWordCount", { count: settings.threadTitleMaxWords })}
            >
              {THREAD_TITLE_MAX_WORDS_OPTIONS.map((option) => (
                <SelectItem hideIndicator key={option} value={String(option)}>
                  {t("settings:titleWordCount", { count: option })}
                </SelectItem>
              ))}
            </SettingsSelectControl>
          }
        />

        <SettingsRow
          id="setting-auto-archive-inactive-chats"
          title="settings:autoArchiveInactiveChats"
          description="settings:autoArchiveInactiveChatsDescription"
          resetAction={
            settings.threadAutoArchiveDays !== defaults.threadAutoArchiveDays ? (
              <SettingResetButton
                label={t("settings:autoArchiveInactiveChats2")}
                onClick={() =>
                  updateSettings({ threadAutoArchiveDays: defaults.threadAutoArchiveDays })
                }
              />
            ) : null
          }
          control={
            <SettingsSelectControl
              value={String(settings.threadAutoArchiveDays)}
              onValueChange={(value) => {
                const days = Number(value);
                if (Schema.is(ThreadAutoArchiveDays)(days)) {
                  updateSettings({ threadAutoArchiveDays: days });
                }
              }}
              ariaLabel={t("settings:autoArchiveInactiveChats")}
              triggerClassName="w-full sm:w-40"
              valueContent={retentionDaysLabel(settings.threadAutoArchiveDays)}
            >
              {THREAD_AUTO_ARCHIVE_DAY_OPTIONS.map((days) => (
                <SelectItem hideIndicator key={days} value={String(days)}>
                  {retentionDaysLabel(days)}
                </SelectItem>
              ))}
            </SettingsSelectControl>
          }
        />

        <SettingsRow
          id="setting-delete-archived-chats"
          title="settings:deleteArchivedChats"
          description="settings:deleteArchivedChatsDescription"
          resetAction={
            settings.archivedThreadDeleteDays !== defaults.archivedThreadDeleteDays ? (
              <SettingResetButton
                label={t("settings:deleteArchivedChats2")}
                onClick={() =>
                  updateSettings({ archivedThreadDeleteDays: defaults.archivedThreadDeleteDays })
                }
              />
            ) : null
          }
          control={
            <SettingsSelectControl
              value={String(settings.archivedThreadDeleteDays)}
              onValueChange={(value) => {
                const days = Number(value);
                if (Schema.is(ArchivedThreadDeleteDays)(days)) {
                  updateSettings({ archivedThreadDeleteDays: days });
                }
              }}
              ariaLabel={t("settings:deleteArchivedChats")}
              triggerClassName="w-full sm:w-40"
              valueContent={retentionDaysLabel(settings.archivedThreadDeleteDays)}
            >
              {ARCHIVED_THREAD_DELETE_DAY_OPTIONS.map((days) => (
                <SelectItem hideIndicator key={days} value={String(days)}>
                  {retentionDaysLabel(days)}
                </SelectItem>
              ))}
            </SettingsSelectControl>
          }
        />

        <SettingsRow
          id="setting-wait-deadline"
          title="settings:waitDeadline"
          description="settings:waitDeadlineDescription"
          resetAction={
            settings.waitDeadlineMinutes !== defaults.waitDeadlineMinutes ? (
              <SettingResetButton
                label={t("settings:waitDeadline2")}
                onClick={() =>
                  updateSettings({ waitDeadlineMinutes: defaults.waitDeadlineMinutes })
                }
              />
            ) : null
          }
          control={
            <SettingsSelectControl
              value={String(settings.waitDeadlineMinutes)}
              onValueChange={(value) => {
                const minutes = Number(value);
                if (Schema.is(WaitDeadlineMinutes)(minutes)) {
                  updateSettings({ waitDeadlineMinutes: minutes });
                }
              }}
              ariaLabel={t("settings:waitDeadline")}
              triggerClassName="w-full sm:w-40"
              valueContent={t("settings:waitDeadlineMinutes", {
                count: settings.waitDeadlineMinutes,
              })}
            >
              {[...new Set([...WAIT_DEADLINE_MINUTE_OPTIONS, settings.waitDeadlineMinutes])]
                .toSorted((left, right) => left - right)
                .map((minutes) => (
                  <SelectItem hideIndicator key={minutes} value={String(minutes)}>
                    {t("settings:waitDeadlineMinutes", { count: minutes })}
                  </SelectItem>
                ))}
            </SettingsSelectControl>
          }
        />

        <BooleanSettingRow
          {...binding}
          id="setting-archive-chats-when-pr-closes"
          settingKey="threadAutoArchiveOnPullRequestClose"
          title="settings:archiveChatsWhenPrCloses"
          description="settings:archiveChatsWhenPrClosesDescription"
          resetLabel="settings:archiveChatsWhenPrCloses2"
          ariaLabel="settings:archiveChatsWhenPrCloses"
        />

        <SettingsRow
          id="setting-enter-while-dictating"
          title="settings:enterWhileDictating"
          description="settings:chooseWhatEnterDoesWhileAVoiceNoteIs"
          resetAction={
            settings.voiceEnterBehavior !== defaults.voiceEnterBehavior ? (
              <SettingResetButton
                label={t("settings:enterWhileDictating2")}
                onClick={() =>
                  updateSettings({
                    voiceEnterBehavior: defaults.voiceEnterBehavior,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={settings.voiceEnterBehavior}
              onValueChange={(value) => updateSettings({ voiceEnterBehavior: value })}
              ariaLabel={t("settings:enterWhileDictating")}
              options={VOICE_ENTER_BEHAVIOR_OPTIONS}
            />
          }
        />

        <BooleanSettingRow
          {...binding}
          id="setting-assistant-output"
          settingKey="enableAssistantStreaming"
          title="settings:changed_assistantOutput"
          description="settings:showTokenByTokenOutputWhileAResponseIs"
          resetLabel="settings:assistantOutput"
          ariaLabel="settings:streamAssistantMessages"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-fold-finished-turns"
          settingKey="collapseFinishedTurns"
          title="settings:foldFinishedTurns"
          description="settings:hideAFinishedTurnSToolCallsAndIntermediate2"
          resetLabel="settings:foldFinishedTurns2"
          ariaLabel="settings:foldFinishedTurns"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-move-sent-messages-to-top"
          settingKey="anchorSentMessagesToTop"
          title="settings:moveSentMessagesToTop"
          description="settings:moveEachSentMessageToTheTopOfThe"
          resetLabel="settings:moveSentMessagesToTop2"
          ariaLabel="settings:moveSentMessagesToTop"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-effort-slider"
          settingKey="composerEffortSlider"
          title="settings:effortSlider"
          description="settings:showEffortAsASliderAtTheBottomOf"
          resetLabel="settings:effortSlider2"
          ariaLabel="settings:showEffortSliderInTheComposer"
        />

        <SettingsRow
          id="setting-effort-bars"
          title="settings:effortDisplay"
          description="settings:effortDisplayDescription"
          resetAction={
            settings.composerEffortBars !== defaults.composerEffortBars ||
            settings.composerEffortLabel !== defaults.composerEffortLabel ? (
              <SettingResetButton
                label={t("settings:effortDisplay")}
                onClick={() =>
                  updateSettings({
                    composerEffortBars: defaults.composerEffortBars,
                    composerEffortLabel: defaults.composerEffortLabel,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={resolveEffortDisplay(settings)}
              onValueChange={(value) =>
                updateSettings({
                  composerEffortBars: value !== "label",
                  composerEffortLabel: value !== "bars",
                })
              }
              ariaLabel={t("settings:effortDisplay")}
              options={EFFORT_DISPLAY_OPTIONS}
            />
          }
        />

        <BooleanSettingRow
          {...binding}
          id="setting-composer-suggestions"
          settingKey="showComposerSuggestions"
          title="settings:showSuggestions"
          description="settings:afterAReplyFinishesShowAPredictedNextMessage"
          resetLabel="settings:showSuggestions2"
          ariaLabel="settings:showPredictedNextMessagesInTheComposer"
        />
        {CHAT_RECAPS_ON &&
        recapsStatus !== "subscription_required" &&
        recapsStatus !== "sign_in_required" ? (
          <BooleanSettingRow
            {...binding}
            id="setting-inbox-chat-recaps"
            settingKey="inboxChatRecapsEnabled"
            title="settings:inboxChatRecaps"
            description="settings:inboxChatRecapsDescription"
            resetLabel="settings:inboxChatRecapsReset"
            ariaLabel="settings:inboxChatRecapsAria"
          />
        ) : null}
      </SettingsSection>

      <SettingsSection title="chat:review">
        <SettingsRow
          id="setting-diff-layout"
          title="settings:diffLayout"
          description="settings:defaultStackedOrSplitLayoutForThreadsWithoutA"
          resetAction={
            defaultDiffRenderMode !== DEFAULT_DIFF_RENDER_MODE ? (
              <SettingResetButton
                label={t("settings:diffLayout2")}
                onClick={() => setDefaultDiffRenderMode(DEFAULT_DIFF_RENDER_MODE)}
              />
            ) : null
          }
          control={
            <SettingsSegmentedControl
              value={defaultDiffRenderMode}
              onValueChange={setDefaultDiffRenderMode}
              ariaLabel={t("settings:diffLayout")}
              options={
                [
                  { value: "stacked", label: t("common:diff_stacked") },
                  { value: "split", label: t("common:diff_split") },
                ] satisfies ReadonlyArray<{ value: DiffRenderMode; label: string }>
              }
            />
          }
        />
        <SettingsRow
          id="setting-open-pull-requests-and-issues"
          title="settings:openPullRequestsAndIssues"
          description="settings:chooseWhereAPullRequestOrIssueLinkIn"
          resetAction={
            settings.githubLinkOpenTarget !== defaults.githubLinkOpenTarget ? (
              <SettingResetButton
                label={t("settings:openPullRequestsAndIssues2")}
                onClick={() =>
                  updateSettings({
                    githubLinkOpenTarget: defaults.githubLinkOpenTarget,
                  })
                }
              />
            ) : null
          }
          control={
            <SettingsSelectControl
              value={settings.githubLinkOpenTarget}
              onValueChange={(value) => {
                if (value !== "app" && value !== "browser" && value !== "external") {
                  return;
                }
                updateSettings({
                  githubLinkOpenTarget: value,
                });
              }}
              ariaLabel={t("settings:openPullRequestsAndIssues")}
              triggerClassName="w-full sm:w-40"
              valueContent={t(GITHUB_LINK_OPEN_TARGET_LABELS[settings.githubLinkOpenTarget])}
            >
              <SelectItem hideIndicator value="app">
                {t(GITHUB_LINK_OPEN_TARGET_LABELS.app)}
              </SelectItem>
              <SelectItem hideIndicator value="browser">
                {t(GITHUB_LINK_OPEN_TARGET_LABELS.browser)}
              </SelectItem>
              <SelectItem hideIndicator value="external">
                {t(GITHUB_LINK_OPEN_TARGET_LABELS.external)}
              </SelectItem>
            </SettingsSelectControl>
          }
        />

        <BooleanSettingRow
          {...binding}
          id="setting-pull-request-diff-colors"
          settingKey="showPullRequestDiffColors"
          title="settings:pullRequestDiffColors"
          description="settings:showAdditionsInGreenAndDeletionsInRedIn"
          resetLabel="settings:pullRequestDiffColors2"
          ariaLabel="settings:showPullRequestDiffColors"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-include-fork-upstreams"
          settingKey="githubInboxIncludeUpstreams"
          title="settings:includeForkUpstreams"
          description="settings:alsoListPullRequestsAndIssuesFromEachProject"
          resetLabel="settings:includeForkUpstreams2"
          ariaLabel="settings:includeForkUpstreamsInCodeReview"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-diff-line-wrapping"
          settingKey="diffWordWrap"
          title="settings:changed_diffLineWrapping"
          description="settings:setTheDefaultWrapStateWhenTheDiffPanel2"
          resetLabel="settings:diffLineWrapping"
          ariaLabel="settings:wrapDiffLinesByDefault"
        />
      </SettingsSection>

      <SettingsSection title="settings:behavior_safetyConfirmations">
        <BooleanSettingRow
          {...binding}
          id="setting-delete-confirmation"
          settingKey="confirmThreadDelete"
          title="settings:changed_deleteConfirmation"
          description="settings:askBeforeDeletingAThreadAndItsChatHistory"
          resetLabel="settings:deleteConfirmation"
          ariaLabel="settings:confirmThreadDeletion"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-archive-confirmation"
          settingKey="confirmThreadArchive"
          title="settings:changed_archiveConfirmation"
          description="settings:askBeforeArchivingAThread"
          resetLabel="settings:archiveConfirmation"
          ariaLabel="settings:confirmThreadArchive"
        />

        <BooleanSettingRow
          {...binding}
          id="setting-terminal-close-confirmation"
          settingKey="confirmTerminalTabClose"
          title="settings:changed_terminalCloseConfirmation"
          description="settings:askBeforeClosingATerminalTabAndClearingIts"
          resetLabel="settings:terminalCloseConfirmation"
          ariaLabel="settings:confirmTerminalTabClose"
        />
      </SettingsSection>
    </div>
  );
}
